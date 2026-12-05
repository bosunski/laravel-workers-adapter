use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{StreamExt, future::BoxFuture, stream};
use laravel::{
    Error, Result,
    storage::{ByteStream, Bytes, Metadata, NotFound, ReadFile, StorageDriver},
};
use worker::{
    Bucket, Object,
    send::{SendFuture, SendWrapper},
};

const PART_BYTES: usize = 5 * 1024 * 1024;

/// A Laravel disk backed by an R2 binding. Reads stream from R2. Writes buffer
/// up to the configured size so R2 can atomically replace an object of known length.
#[derive(Clone, Debug)]
pub struct R2Storage {
    bucket: SendWrapper<Bucket>,
    write_limit: usize,
    download_url: Option<fn(&str, SystemTime) -> Result<String>>,
}

impl R2Storage {
    /// Wraps a bucket and sets the maximum buffered size of a write.
    pub fn new(bucket: Bucket, write_limit: usize) -> Self {
        Self {
            bucket: SendWrapper::new(bucket),
            write_limit,
            download_url: None,
        }
    }

    /// Supplies a signer for temporary download URLs, usually a Laravel signed route.
    #[must_use]
    pub fn with_download_urls(mut self, sign: fn(&str, SystemTime) -> Result<String>) -> Self {
        self.download_url = Some(sign);
        self
    }

    async fn publish(&self, path: &str, bytes: Vec<u8>) -> Result<()> {
        if bytes.len() <= PART_BYTES {
            let stored = self
                .bucket
                .put(path, bytes)
                .execute()
                .await
                .map_err(binding_error)?;
            stored.ok_or_else(|| Error::msg("R2 did not publish the object"))?;
            return Ok(());
        }

        let upload = self
            .bucket
            .create_multipart_upload(path)
            .execute()
            .await
            .map_err(binding_error)?;
        let mut parts = Vec::new();
        for (index, chunk) in bytes.chunks(PART_BYTES).enumerate() {
            let number = u16::try_from(index + 1).map_err(|_| Error::msg("Too many R2 parts"))?;
            match upload.upload_part(number, chunk.to_vec()).await {
                Ok(part) => parts.push(part),
                Err(error) => {
                    let _ = upload.abort().await;
                    return Err(binding_error(error));
                }
            }
        }

        let upload_id = upload.upload_id().await;
        if let Err(error) = upload.complete(parts).await {
            if let Ok(incomplete) = self.bucket.resume_multipart_upload(path, &upload_id) {
                let _ = incomplete.abort().await;
            }
            return Err(binding_error(error));
        }
        Ok(())
    }
}

impl StorageDriver for R2Storage {
    fn read<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<ReadFile>> {
        Box::pin(SendFuture::new(async move {
            let object = self
                .bucket
                .get(path)
                .execute()
                .await
                .map_err(binding_error)?;
            let object = object.ok_or_else(|| NotFound::new(path).into_error())?;
            let metadata = object_metadata(&object);
            let body = object
                .body()
                .ok_or_else(|| Error::msg("R2 returned an object without a body"))?;
            let source = SendWrapper::new(body.stream().map_err(binding_error)?);
            let stream = stream::unfold(source, |mut source| async move {
                let chunk = SendFuture::new(source.next()).await?;
                Some((chunk.map(Bytes::from).map_err(binding_error), source))
            });
            Ok(ReadFile::new(metadata, Box::pin(stream)))
        }))
    }

    fn write<'a>(&'a self, path: &'a str, mut stream: ByteStream) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let mut bytes = Vec::new();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                if chunk.len() > self.write_limit - bytes.len() {
                    return Err(Error::msg(format!(
                        "R2 write exceeds {} bytes",
                        self.write_limit
                    )));
                }
                bytes.extend_from_slice(&chunk);
            }

            SendFuture::new(self.publish(path, bytes)).await
        })
    }

    fn metadata<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<Metadata>> {
        Box::pin(SendFuture::new(async move {
            let object = self.bucket.head(path).await.map_err(binding_error)?;
            let object = object.ok_or_else(|| NotFound::new(path).into_error())?;
            Ok(object_metadata(&object))
        }))
    }

    fn delete<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(SendFuture::new(async move {
            self.bucket.delete(path).await.map_err(binding_error)
        }))
    }

    fn temporary_download_url(&self, path: &str, expires: SystemTime) -> Result<String> {
        let sign = self
            .download_url
            .ok_or_else(|| Error::msg("This R2 disk has no download URL signer"))?;
        sign(path, expires)
    }
}

fn object_metadata(object: &Object) -> Metadata {
    let mut metadata = Metadata::new(object.size());
    metadata.content_type = object.http_metadata().content_type;
    metadata.last_modified =
        UNIX_EPOCH.checked_add(Duration::from_millis(object.uploaded().as_millis()));
    metadata
}

fn binding_error(error: worker::Error) -> Error {
    Error::msg(error.to_string())
}
