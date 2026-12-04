use laravel::foundation::ApplicationBuilder;
use worker::Env;

#[cfg(feature = "r2-storage")]
use laravel::{
    container::{Container, Registrar},
    foundation::ServiceProvider,
    storage::{Disk, StorageManager},
};

/// Map Cloudflare bindings to Laravel connections and expose the raw `Env` in the container.
pub struct WorkerBindings<'a> {
    application: ApplicationBuilder,
    env: &'a Env,
    #[cfg(feature = "r2-storage")]
    disks: Vec<(&'static str, Disk)>,
}

impl<'a> WorkerBindings<'a> {
    pub fn new(application: ApplicationBuilder, env: &'a Env) -> Self {
        Self {
            application,
            env,
            #[cfg(feature = "r2-storage")]
            disks: Vec::new(),
        }
    }

    /// Use a D1 binding as Laravel's primary database.
    #[cfg(feature = "d1-database")]
    pub fn d1(mut self, connection: &'static str, binding: &str) -> worker::Result<Self> {
        use laravel::config::database::ConnectionConfig;

        self.env.d1(binding)?;
        let url = format!("d1://{binding}");
        let env = self.env.clone();
        self.application = self
            .application
            .with_config(move |config, _| {
                config.database.default = connection.into();
                config
                    .database
                    .add_connection(connection, ConnectionConfig::new(url));
            })
            .with_services(move |services| {
                services.instance(crate::database::d1_connections(env));
            });
        Ok(self)
    }

    /// Store sessions with Laravel's database driver, using the given named connection.
    #[cfg(feature = "d1-database")]
    pub fn database_sessions(mut self, connection: &'static str) -> Self {
        self.application = self.application.with_config(move |config, _| {
            config.session.driver = laravel::config::session::Driver::Database;
            config.session.connection = Some(connection.into());
        });
        self
    }

    /// Register a named Laravel filesystem disk backed by an R2 bucket.
    #[cfg(feature = "r2-storage")]
    pub fn r2_disk(
        mut self,
        name: &'static str,
        binding: &str,
        write_limit: usize,
    ) -> worker::Result<Self> {
        let disk = Disk::from_driver(crate::r2::R2Storage::new(
            self.env.bucket(binding)?,
            write_limit,
        ));
        self.disks.push((name, disk));
        Ok(self)
    }

    /// Use a Workers queue as Laravel's default queue connection.
    #[cfg(feature = "queues")]
    pub fn queue(
        mut self,
        connection: &'static str,
        binding: &str,
        queue: String,
    ) -> worker::Result<Self> {
        use laravel::config::queue::ConnectionConfig;

        let binding = self.env.queue(binding)?;
        let driver_queue = queue.clone();
        self.application = self
            .application
            .with_config(move |config, _| {
                config.queue.default = connection.into();
                config.queue.add_connection(
                    connection,
                    ConnectionConfig::custom(connection).queue(queue),
                );
            })
            .with_services(move |services| {
                services.queue().extend(connection, move |_, _| {
                    let binding = binding.clone();
                    let queue = driver_queue.clone();
                    async move { Ok(crate::queue::WorkersQueue::new(binding, queue)) }
                });
            });
        Ok(self)
    }

    /// Register a Laravel broadcasting connection backed by a Durable Object namespace.
    #[cfg(feature = "broadcasting")]
    pub fn broadcast(
        mut self,
        connection: &'static str,
        binding: &str,
        prefix: &str,
    ) -> worker::Result<Self> {
        use laravel::config::broadcasting::ConnectionConfig;
        use std::sync::Arc;

        let driver = Arc::new(crate::broadcast::DurableBroadcast::new(
            self.env.durable_object(binding)?,
            prefix,
        ));
        self.application = self.application.with_config(move |config, _| {
            config
                .broadcasting
                .add_connection(connection, ConnectionConfig::Custom(driver));
        });
        Ok(self)
    }

    pub fn finish(self) -> ApplicationBuilder {
        let env = self.env.clone();
        let application = self.application.with_services(move |services| {
            services.instance(env);
        });

        #[cfg(feature = "r2-storage")]
        let application = if self.disks.is_empty() {
            application
        } else {
            application.with_providers(|providers| {
                providers.add(WorkersStorage(self.disks));
            })
        };

        application
    }
}

#[cfg(feature = "r2-storage")]
struct WorkersStorage(Vec<(&'static str, Disk)>);

#[cfg(feature = "r2-storage")]
impl ServiceProvider for WorkersStorage {
    fn register(&self, services: &mut Registrar) {
        let config = services.config();
        let filesystems = config.filesystems.clone();
        let base_path = config.app.base_path.clone();
        let disks = self.0.clone();

        services.singleton(move |_| {
            let storage = StorageManager::new(&filesystems, &base_path);
            let disks = disks.clone();
            async move {
                for (name, disk) in disks {
                    storage.register(name, disk)?;
                }
                Ok(storage)
            }
        });
    }

    async fn boot(&self, app: &Container) -> laravel::Result<()> {
        // Laravel's synchronous storage facade needs the manager ready after boot.
        app.resolve::<StorageManager>().await?;
        Ok(())
    }
}
