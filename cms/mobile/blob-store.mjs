// A site-scoped store supplied by the runtime. Conditional write failures return false.
export function mobileStore(nativeStore) {
  return {
    async read(key) {
      const row = await nativeStore.getWithMetadata(key, { type: 'json', consistency: 'strong' });
      if (row === null) return null;
      if (!row.etag) throw new Error('CMS data has no version');
      return { value: row.data, version: row.etag };
    },
    async write(key, value, expectedVersion) {
      const condition = expectedVersion === null ? { onlyIfNew: true } : { onlyIfMatch: expectedVersion };
      const { modified } = await nativeStore.setJSON(key, value, condition);
      return modified;
    },
  };
}
