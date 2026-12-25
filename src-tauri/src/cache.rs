//! LRU 快取。
//!
//! 兩級快取：
//! - **解碼快取**（頁 → 已解碼 `DynamicImage`）：免去重複解碼，
//!   切換縮放模式時只需重新縮放。
//! - **算繪快取**（`RenderKey` → 最終 PNG 位元組）：相同參數的頁面直接命中，
//!   配合背景預載，順序閱讀翻頁當下零運算。
//!
//! 同時限制筆數與位元組：頁面大小相差懸殊，只限筆數時大圖會吃掉數 GB。

use std::hash::Hash;

use lru::LruCache;

/// 以筆數與總位元組為界的 LRU。值以 `Arc` 共用；淘汰後，待使用中的人放手即釋放。
pub struct Lru<K: Hash + Eq, V: Clone> {
    inner: LruCache<K, (V, usize)>,
    capacity: usize,
    budget: usize,
    bytes: usize,
}

impl<K: Hash + Eq, V: Clone> Lru<K, V> {
    pub fn new(capacity: usize, budget: usize) -> Self {
        Self {
            inner: LruCache::unbounded(),
            capacity: capacity.max(1),
            budget,
            bytes: 0,
        }
    }

    /// 取出並更新近用順序。
    pub fn get(&mut self, key: &K) -> Option<V> {
        self.inner.get(key).map(|(value, _)| value.clone())
    }

    /// 放入並淘汰最久未用者。單筆即超過上限時不收，也不影響既有內容。
    pub fn put(&mut self, key: K, value: V, bytes: usize) {
        if bytes > self.budget {
            return;
        }
        if let Some((_, old)) = self.inner.put(key, (value, bytes)) {
            self.bytes -= old;
        }
        self.bytes += bytes;
        while self.inner.len() > self.capacity || self.bytes > self.budget {
            let Some((_, (_, old))) = self.inner.pop_lru() else { break };
            self.bytes -= old;
        }
    }

    pub fn clear(&mut self) {
        self.inner.clear();
        self.bytes = 0;
    }

    #[cfg(test)]
    pub fn contains(&self, key: &K) -> bool {
        self.inner.contains(key)
    }

    #[cfg(test)]
    pub fn usage(&self) -> (usize, usize) {
        (self.inner.len(), self.bytes)
    }
}

/// 算繪快取的鍵：唯一決定一張最終 PNG 的所有參數。
#[derive(Hash, Eq, PartialEq, Clone, Copy)]
pub struct RenderKey {
    pub session_id: u64,
    pub index: usize,
    /// 縮放模式代碼（見 RenderRequest::key）。
    pub mode: u8,
    pub viewport_w: u32,
    pub viewport_h: u32,
    /// 固定倍率 ×1000 後取整，使浮點可入鍵。
    pub scale_milli: u32,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn both_limits_hold_and_evicted_values_are_released() {
        let mut cache = Lru::new(3, 100);
        let first = Arc::new(1);
        cache.put(1, first.clone(), 40);
        cache.put(2, Arc::new(2), 40);
        assert_eq!(cache.usage(), (2, 80));
        assert!(cache.get(&1).is_some()); // 1 較新，先淘汰 2
        cache.put(3, Arc::new(3), 40);
        assert!(cache.contains(&1) && !cache.contains(&2));
        cache.put(1, first.clone(), 10); // 取代時只算新的大小
        assert_eq!(cache.usage(), (2, 50));
        cache.put(4, Arc::new(4), 1);
        cache.put(5, Arc::new(5), 1);
        assert_eq!(cache.usage(), (3, 12), "the entry limit holds as well");
        cache.put(6, Arc::new(6), 101);
        assert_eq!(cache.usage(), (3, 12), "an oversized entry leaves the rest alone");
        cache.put(7, Arc::new(7), 100);
        assert_eq!(cache.usage(), (1, 100));
        assert_eq!(Arc::strong_count(&first), 1);
        cache.clear();
        assert_eq!(cache.usage(), (0, 0));
    }
}
