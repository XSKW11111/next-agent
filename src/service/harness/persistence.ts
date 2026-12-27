// PostgreSQL jsonb rejects NUL and invalid surrogate pairs even inside
// metadata or object keys. Check the decoded values, never the JSON wire
// string: a literal backslash followed by u0000 is valid text.
export function persistable(value: unknown): boolean {
  if (typeof value === "string") return !/[\u0000\uD800-\uDFFF]/u.test(value);
  if (typeof value === "number") return Number.isFinite(value);
  if (value === null || value === undefined || typeof value === "boolean") return true;
  if (typeof value !== "object") return false;
  return Object.entries(value).every(([key, entry]) => persistable(key) && persistable(entry));
}
