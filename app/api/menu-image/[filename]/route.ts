import fs from "node:fs/promises";
import path from "node:path";

export const dynamic = "force-dynamic";

const DEFAULT_GITHUB_REPO = "shivassalal-svg/shivas-cafe-menu";
const DEFAULT_GITHUB_BRANCH = "main";
const SAFE_FILENAME_RE = /^[a-f0-9]{16}\.(webp|jpg|png|gif|svg|avif|bmp)$/i;

const EXT_TO_MIME: Record<string, string> = {
  webp: "image/webp",
  jpg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
};

export async function GET(
  _request: Request,
  context: { params: Promise<{ filename: string }> },
) {
  const { filename } = await context.params;
  if (!SAFE_FILENAME_RE.test(filename)) {
    return new Response("Invalid image filename.", { status: 400 });
  }

  const ext = filename.split(".").pop()!.toLowerCase();
  const contentType = EXT_TO_MIME[ext] || "application/octet-stream";
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
  };
  if (ext === "svg") {
    headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
  }

  // 1. Fast path: serve from local/bundled public/menu-images if present
  const localPath = path.join(process.cwd(), "public", "menu-images", filename);
  try {
    const fileBytes = await fs.readFile(localPath);
    return new Response(fileBytes, { status: 200, headers });
  } catch {
    // Not yet in the deployed bundle; fetch straight from GitHub so newly uploaded photos work immediately.
  }

  // 2. Fallback: fetch raw image bytes from GitHub repository
  const repo = process.env.GITHUB_REPO?.trim() || DEFAULT_GITHUB_REPO;
  const branch = process.env.GITHUB_BRANCH?.trim() || DEFAULT_GITHUB_BRANCH;
  const token = process.env.GITHUB_TOKEN?.trim() || "";
  const url = `https://api.github.com/repos/${repo}/contents/public/menu-images/${filename}?ref=${encodeURIComponent(branch)}`;

  const doFetch = (useToken: boolean) => {
    const reqHeaders: Record<string, string> = {
      Accept: "application/vnd.github.raw+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (useToken && token) {
      reqHeaders.Authorization = `token ${token}`;
    }
    return fetch(url, {
      headers: reqHeaders,
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });
  };

  try {
    let res = await doFetch(Boolean(token));
    if (res.status === 401 && token) {
      res = await doFetch(false);
    }
    if (!res.ok) {
      return new Response("Image not found.", { status: res.status === 404 ? 404 : 502 });
    }
    const bytes = await res.arrayBuffer();
    return new Response(bytes, { status: 200, headers });
  } catch {
    return new Response("Unable to load image.", { status: 502 });
  }
}
