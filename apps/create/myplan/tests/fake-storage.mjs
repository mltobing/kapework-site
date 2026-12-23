/**
 * list() and remove() for the in-memory storage fakes, with supabase-js result
 * shapes. `photos` maps object path -> blob. Upload times default to long ago;
 * a test sets photos.times.set(path, ms) to make an object look new.
 */
export function listAndRemove(photos, calls = { list: 0, remove: [] }) {
  photos.times ??= new Map();
  return {
    list: async (folder, { limit = 100, offset = 0 } = {}) => {
      calls.list++;
      const names = [...photos.keys()].filter(path => path.startsWith(`${folder}/`))
        .map(path => path.slice(folder.length + 1)).sort();
      return { data: names.slice(offset, offset + limit).map(name => ({ name,
        created_at: new Date(photos.times.get(`${folder}/${name}`) ?? Date.UTC(2020, 0, 1)).toISOString() })), error: null };
    },
    remove: async paths => {
      calls.remove.push(...paths);
      const data = paths.filter(path => photos.delete(path)).map(name => ({ name }));
      return { data, error: null };
    },
  };
}
