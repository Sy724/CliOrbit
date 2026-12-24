/**
 * Cross-platform path helpers supporting POSIX (`/Users/...`),
 * Windows drive (`C:\Users\...`, `C:/Users/...`), and UNC (`\\server\share\...`) paths.
 */

export function isAbsolutePath(p: string): boolean {
  if (!p) return false;
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

export function isWindowsStylePath(p: string): boolean {
  return p.includes("\\") || /^[A-Za-z]:(?:[\\/]|$)/.test(p);
}

/**
 * Strip trailing `/` or `\` while preserving roots (`/`, `C:\`, `C:/`).
 */
export function normalizeWorkspacePath(p: string | null | undefined): string {
  if (!p) return "";
  const trimmed = p.trim();
  if (!trimmed) return "";
  if (/^[A-Za-z]:[\\/]+$/.test(trimmed)) {
    return trimmed.slice(0, 2) + (trimmed.includes("\\") ? "\\" : "/");
  }
  const stripped = trimmed.replace(/[\\/]+$/, "");
  return stripped || "/";
}

/**
 * Canonical form strictly for prefix/equality comparisons across mixed slashes
 * and Windows drive-letter casing (`C:\repo\src` -> `c:/repo/src`).
 */
export function normalizePathForCompare(p: string): string {
  const fwd = p.trim().replace(/\\/g, "/");
  if (/^[A-Za-z]:\/+$/.test(fwd)) {
    return `${fwd[0].toLowerCase()}:/`;
  }
  const noTrail = fwd.replace(/\/+$/, "");
  const loweredDrive = /^[A-Za-z]:/.test(noTrail)
    ? `${noTrail[0].toLowerCase()}${noTrail.slice(1)}`
    : noTrail;
  return loweredDrive || "/";
}

export function pathsEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

export function pathBasename(p: string): string {
  const clean = normalizeWorkspacePath(p);
  if (clean === "/" || /^[A-Za-z]:[\\/]$/.test(clean)) return clean;
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  return parts.pop() ?? clean;
}

export function pathDirname(p: string): string {
  const clean = normalizeWorkspacePath(p);
  if (!clean || clean === "/") return "/";
  if (/^[A-Za-z]:[\\/]$/.test(clean)) return clean;
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (idx < 0) return "";
  if (idx === 0) return "/";
  if (idx === 2 && /^[A-Za-z]:/.test(clean)) {
    return `${clean.slice(0, 2)}${clean[idx]}`;
  }
  return clean.slice(0, idx);
}

export function joinPath(base: string, rel: string): string {
  const cleanBase = normalizeWorkspacePath(base);
  const cleanRel = rel.replace(/^(?:\.[\\/])+/, "");
  if (!cleanBase) return cleanRel;
  if (!cleanRel) return cleanBase;
  const sep = isWindowsStylePath(cleanBase) ? "\\" : "/";
  const relNorm = isWindowsStylePath(cleanBase)
    ? cleanRel.replace(/\//g, "\\")
    : cleanRel.replace(/\\/g, "/");
  if (cleanBase.endsWith("/") || cleanBase.endsWith("\\")) {
    return `${cleanBase}${relNorm}`;
  }
  return `${cleanBase}${sep}${relNorm}`;
}

export function relativePath(fullPath: string, root: string | null | undefined): string {
  if (!root) return fullPath;
  const normFull = normalizePathForCompare(fullPath);
  const normRoot = normalizePathForCompare(root);
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  if (normFull.startsWith(prefix)) {
    return fullPath.replace(/\\/g, "/").slice(prefix.length);
  }
  return fullPath;
}

export function isSubPath(child: string, parent: string): boolean {
  const normChild = normalizePathForCompare(child);
  const normParent = normalizePathForCompare(parent);
  const prefix = normParent.endsWith("/") ? normParent : `${normParent}/`;
  return normChild.startsWith(prefix);
}

export function stripFileUriPrefix(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("file://localhost/")) {
    s = s.slice("file://localhost".length);
  } else if (s.startsWith("file://")) {
    s = s.slice("file://".length);
  }
  try {
    s = decodeURIComponent(s);
  } catch {
    // keep raw if malformed percent encoding
  }
  // Windows file URI: `/C:/Users/...` -> `C:/Users/...`
  if (/^\/[A-Za-z]:[\\/]/.test(s)) {
    s = s.slice(1);
  }
  return s;
}
