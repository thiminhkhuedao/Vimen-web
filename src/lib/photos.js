// src/lib/photos.js

const files = import.meta.glob("../assets/photos/*.{jpg,jpeg,png,webp}", {
  eager: true,
  query: "?url",
  import: "default",
});

const byName = {};
for (const [path, url] of Object.entries(files)) {
  byName[path.split("/").pop().replace(/\.[^.]+$/, "")] = url;
}

export function photo(path) {
  const name = path.split("/").pop().replace(/\.[^.]+$/, "");
  return byName[name] || path;
}