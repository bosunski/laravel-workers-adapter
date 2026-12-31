// The order of each donor's suffix is part of the persisted buckets-v1 format.
pub(crate) const BUCKETS: usize = 16_384;

pub(crate) fn owners(base: usize, count: usize) -> Vec<u16> {
    let mut groups = (0..base)
        .map(|index| (index..BUCKETS).step_by(base).collect::<Vec<_>>())
        .collect::<Vec<_>>();

    for size in base + 1..=count {
        let mut appended = Vec::with_capacity(BUCKETS / size);
        for (index, group) in groups.iter_mut().enumerate() {
            let quota = BUCKETS / size + usize::from(index < BUCKETS % size);
            appended.extend(group.drain(quota..));
        }
        groups.push(appended);
    }

    let mut map = vec![0; BUCKETS];
    for (index, group) in groups.into_iter().enumerate() {
        for bucket in group {
            map[bucket] = index as u16;
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_expansion_preserves_the_original_suffix_rule() {
        for base in [2, 3, 10, 100] {
            let cutoff = BUCKETS - BUCKETS / (base + 1);
            for (bucket, owner) in owners(base, base + 1).into_iter().enumerate() {
                let expected = if bucket < cutoff { bucket % base } else { base };
                assert_eq!(usize::from(owner), expected);
            }
        }
    }

    #[test]
    fn repeated_expansions_move_only_the_new_share_and_keep_every_shard_balanced() {
        let mut previous = owners(2, 2);
        for count in 3..=101 {
            let next = owners(2, count);
            let mut sizes = vec![0; count];
            for (old, new) in previous.iter().zip(&next) {
                let index = usize::from(*new);
                assert!(old == new || index == count - 1);
                sizes[index] += 1;
            }
            assert_eq!(sizes[count - 1], BUCKETS / count);
            assert!(
                sizes
                    .iter()
                    .all(|n| (BUCKETS / count..=BUCKETS.div_ceil(count)).contains(n))
            );
            previous = next;
        }
    }
}
