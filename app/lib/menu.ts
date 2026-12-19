import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export type MenuItem = {
  id: string;
  name: string;
  price: string;
  description: string;
  image: string;
  sortOrder: number;
  outOfStock?: boolean;
};

export type MenuCategory = {
  id: string;
  name: string;
  sortOrder: number;
  items: MenuItem[];
};

const DEFAULT_GITHUB_REPO = "shivassalal-svg/shivas-cafe-menu";
const DEFAULT_GITHUB_BRANCH = "main";
const MENU_FILE_PATH = "data/menu-data.json";
const MENU_IMAGES_DIR = "public/menu-images";
const LOCAL_MENU_FILE = path.join(process.cwd(), "data", "menu-data.json");
const LOCAL_IMAGES_DIR = path.join(process.cwd(), "public", "menu-images");
const CACHE_TTL_MS = 3000;
const MAX_CONFLICT_RETRIES = 3;

const MIME_TO_EXT: Record<string, string> = {
  "image/webp": "webp",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/bmp": "bmp",
};

// In-memory read cache (never used as authoritative write base)
let memoryMenu: MenuCategory[] | null = null;
let lastMenuFetchTime = 0;
let lastGithubEtag: string | null = null;

function getGithubConfig() {
  const token = process.env.GITHUB_TOKEN?.trim() || "";
  const repo = process.env.GITHUB_REPO?.trim() || DEFAULT_GITHUB_REPO;
  const branch = process.env.GITHUB_BRANCH?.trim() || DEFAULT_GITHUB_BRANCH;
  return { token, repo, branch };
}

function isProductionEnv(): boolean {
  return Boolean(process.env.VERCEL);
}

function stripEtagQuotes(etag: string | null): string | null {
  if (!etag) return null;
  const cleaned = etag.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
  return cleaned || null;
}

function normalizeMenu(data: unknown): MenuCategory[] {
  if (!Array.isArray(data)) {
    throw new Error("Menu data is invalid (expected a list of categories).");
  }
  return data.map((category, categoryIndex) => {
    const rawCat = (category ?? {}) as Record<string, unknown>;
    const rawItems = Array.isArray(rawCat.items) ? rawCat.items : [];
    return {
      id: typeof rawCat.id === "string" && rawCat.id.trim()
        ? rawCat.id
        : `category-${String(categoryIndex).padStart(2, "0")}`,
      name: typeof rawCat.name === "string" && rawCat.name.trim()
        ? rawCat.name
        : "Untitled Category",
      sortOrder: typeof rawCat.sortOrder === "number" ? rawCat.sortOrder : categoryIndex,
      items: rawItems.map((item, itemIndex) => {
        const rawItem = (item ?? {}) as Record<string, unknown>;
        return {
          id: typeof rawItem.id === "string" && rawItem.id.trim()
            ? rawItem.id
            : `item-${categoryIndex}-${itemIndex}`,
          name: typeof rawItem.name === "string" ? rawItem.name : "",
          price: typeof rawItem.price === "string" ? rawItem.price : "",
          description: typeof rawItem.description === "string" ? rawItem.description : "",
          image: typeof rawItem.image === "string" ? rawItem.image : "",
          sortOrder: typeof rawItem.sortOrder === "number" ? rawItem.sortOrder : itemIndex,
          outOfStock: Boolean(rawItem.outOfStock),
        };
      }),
    };
  });
}

async function readGithubError(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return `HTTP ${res.status}`;
    const parsed = JSON.parse(text) as { message?: string };
    return parsed.message ? `HTTP ${res.status}: ${parsed.message}` : `HTTP ${res.status}: ${text.slice(0, 200)}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

async function fetchMenuFromGithub(options: {
  fresh: boolean;
  allowUnauthenticatedFallback: boolean;
}): Promise<{ menu: MenuCategory[]; sha: string | null }> {
  const { token, repo, branch } = getGithubConfig();
  const url = `https://api.github.com/repos/${repo}/contents/${MENU_FILE_PATH}?ref=${encodeURIComponent(branch)}`;

  const doFetch = async (useToken: boolean) => {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github.raw+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (useToken && token) {
      headers.Authorization = `token ${token}`;
    }
    if (!options.fresh && lastGithubEtag && memoryMenu) {
      headers["If-None-Match"] = lastGithubEtag;
    }
    return fetch(url, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });
  };

  let res = await doFetch(Boolean(token));

  // If a stored token is expired/invalid during a read-only request on a public repo,
  // retry once unauthenticated so the customer QR menu stays online.
  if (res.status === 401 && token && options.allowUnauthenticatedFallback) {
    console.warn("GITHUB_TOKEN rejected (401) during menu read; retrying unauthenticated.");
    res = await doFetch(false);
  }

  if (res.status === 304 && memoryMenu) {
    lastMenuFetchTime = Date.now();
    return {
      menu: memoryMenu,
      sha: stripEtagQuotes(lastGithubEtag),
    };
  }

  if (!res.ok) {
    const errMsg = await readGithubError(res);
    throw new Error(`Unable to read live menu from GitHub (${errMsg}).`);
  }

  const etag = res.headers.get("etag");
  const sha = stripEtagQuotes(etag);
  const rawText = await res.text();
  const parsed = JSON.parse(rawText) as unknown;

  // Defensive fallback if GitHub ever returns a JSON metadata envelope (e.g. >1MB default accept)
  let menuPayload: unknown = parsed;
  let resolvedSha = sha;
  if (parsed && !Array.isArray(parsed) && typeof parsed === "object") {
    const envelope = parsed as { sha?: string; content?: string; download_url?: string };
    if (envelope.sha) resolvedSha = envelope.sha;
    if (envelope.content) {
      menuPayload = JSON.parse(Buffer.from(envelope.content, "base64").toString("utf-8"));
    } else if (envelope.sha && token) {
      const blobRes = await fetch(
        `https://api.github.com/repos/${repo}/git/blobs/${envelope.sha}`,
        {
          headers: {
            Authorization: `token ${token}`,
            Accept: "application/vnd.github.raw+json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          cache: "no-store",
          signal: AbortSignal.timeout(10000),
        },
      );
      if (!blobRes.ok) {
        throw new Error(`Unable to read menu blob from GitHub (${await readGithubError(blobRes)}).`);
      }
      menuPayload = JSON.parse(await blobRes.text());
    } else if (envelope.download_url) {
      const dlRes = await fetch(envelope.download_url, {
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      });
      if (!dlRes.ok) {
        throw new Error(`Unable to download menu data from GitHub (${await readGithubError(dlRes)}).`);
      }
      menuPayload = JSON.parse(await dlRes.text());
    }
  }

  const normalized = normalizeMenu(menuPayload);
  memoryMenu = normalized;
  lastMenuFetchTime = Date.now();
  if (resolvedSha) {
    lastGithubEtag = `"${resolvedSha}"`;
  } else if (etag) {
    lastGithubEtag = etag;
  }

  return { menu: normalized, sha: resolvedSha };
}

async function readLocalMenu(): Promise<MenuCategory[]> {
  const localData = await fs.readFile(LOCAL_MENU_FILE, "utf-8");
  return normalizeMenu(JSON.parse(localData));
}

async function writeLocalMenu(menu: MenuCategory[]): Promise<MenuCategory[]> {
  const normalized = normalizeMenu(menu);
  const jsonStr = JSON.stringify(normalized, null, 2);
  await fs.writeFile(LOCAL_MENU_FILE, jsonStr, "utf-8");
  memoryMenu = normalized;
  lastMenuFetchTime = Date.now();
  return normalized;
}

async function putMenuToGithub(menu: MenuCategory[], sha: string | null, message: string): Promise<Response> {
  const { token, repo, branch } = getGithubConfig();
  if (!token) {
    throw new Error("Missing GITHUB_TOKEN environment variable. Production menu edits cannot be saved.");
  }

  const normalized = normalizeMenu(menu);
  const jsonStr = JSON.stringify(normalized, null, 2);
  const body: Record<string, unknown> = {
    message,
    content: Buffer.from(jsonStr, "utf-8").toString("base64"),
    branch,
  };
  if (sha) body.sha = sha;

  return fetch(`https://api.github.com/repos/${repo}/contents/${MENU_FILE_PATH}`, {
    method: "PUT",
    headers: {
      Authorization: `token ${token}`,
      "Content-Type": "application/json",
      Accept: "application/vnd.github.v3+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
}

async function persistUploadedImage(image: string): Promise<string> {
  const trimmed = image.trim();
  if (!trimmed.startsWith("data:image/")) {
    return trimmed;
  }

  const match = trimmed.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) {
    throw new Error("Uploaded image format is invalid.");
  }

  const mime = match[1].toLowerCase();
  const ext = MIME_TO_EXT[mime];
  if (!ext) {
    throw new Error(`Unsupported image format (${mime}).`);
  }

  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length) {
    throw new Error("Uploaded image is empty.");
  }
  if (buffer.length > 3 * 1024 * 1024) {
    throw new Error("Uploaded image is too large (max 3 MB).");
  }

  const hash = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 16);
  const filename = `${hash}.${ext}`;
  const { token, repo, branch } = getGithubConfig();

  if (token) {
    const repoPath = `${MENU_IMAGES_DIR}/${filename}`;
    const checkUrl = `https://api.github.com/repos/${repo}/contents/${repoPath}?ref=${encodeURIComponent(branch)}`;
    const checkRes = await fetch(checkUrl, {
      method: "HEAD",
      headers: {
        Authorization: `token ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });

    if (checkRes.status === 401 || checkRes.status === 403) {
      throw new Error("GitHub token is expired or missing write access. Renew GITHUB_TOKEN in Vercel to upload photos.");
    }

    if (checkRes.status === 404) {
      const putRes = await fetch(`https://api.github.com/repos/${repo}/contents/${repoPath}`, {
        method: "PUT",
        headers: {
          Authorization: `token ${token}`,
          "Content-Type": "application/json",
          Accept: "application/vnd.github.v3+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify({
          message: `Upload menu image ${filename} via Admin Studio`,
          content: buffer.toString("base64"),
          branch,
        }),
        signal: AbortSignal.timeout(15000),
      });

      // 422 usually means the content-addressed file already exists from a parallel upload.
      if (!putRes.ok && putRes.status !== 422) {
        const errMsg = await readGithubError(putRes);
        throw new Error(`Unable to upload image to GitHub (${errMsg}).`);
      }
    } else if (!checkRes.ok) {
      throw new Error(`Unable to verify image storage on GitHub (${await readGithubError(checkRes)}).`);
    }

    return `/api/menu-image/${filename}`;
  }

  if (isProductionEnv()) {
    throw new Error("Missing GITHUB_TOKEN environment variable. Production photos cannot be saved.");
  }

  await fs.mkdir(LOCAL_IMAGES_DIR, { recursive: true });
  const localOut = path.join(LOCAL_IMAGES_DIR, filename);
  try {
    await fs.access(localOut);
  } catch {
    await fs.writeFile(localOut, buffer);
  }
  return `/menu-images/${filename}`;
}

async function loadMenuForRead(): Promise<MenuCategory[]> {
  const now = Date.now();
  if (memoryMenu && now - lastMenuFetchTime < CACHE_TTL_MS) {
    return memoryMenu;
  }

  const { token } = getGithubConfig();
  if (token || isProductionEnv()) {
    try {
      const { menu } = await fetchMenuFromGithub({
        fresh: false,
        allowUnauthenticatedFallback: true,
      });
      return menu;
    } catch (err) {
      console.error("Failed to fetch menu from GitHub:", err);
      // Keep last known good in-memory state on transient outage rather than reverting.
      if (memoryMenu) {
        return memoryMenu;
      }
      throw err;
    }
  }

  const localMenu = await readLocalMenu();
  memoryMenu = localMenu;
  lastMenuFetchTime = now;
  return localMenu;
}

async function mutateMenu(
  commitMessage: string,
  mutator: (menu: MenuCategory[]) => void | Promise<void>,
): Promise<MenuCategory[]> {
  const { token } = getGithubConfig();

  if (!token) {
    if (isProductionEnv()) {
      throw new Error(
        "Menu storage is not configured: set a valid GITHUB_TOKEN in Vercel environment variables.",
      );
    }
    const localMenu = await readLocalMenu();
    await mutator(localMenu);
    return writeLocalMenu(localMenu);
  }

  for (let attempt = 1; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    const { menu, sha } = await fetchMenuFromGithub({
      fresh: true,
      allowUnauthenticatedFallback: false,
    });

    const workingCopy = JSON.parse(JSON.stringify(menu)) as MenuCategory[];
    await mutator(workingCopy);
    const normalized = normalizeMenu(workingCopy);

    const putRes = await putMenuToGithub(normalized, sha, commitMessage);
    if (putRes.status === 409 && attempt < MAX_CONFLICT_RETRIES) {
      console.warn(`GitHub SHA conflict saving menu (attempt ${attempt}); retrying with fresh state.`);
      continue;
    }

    if (putRes.status === 401 || putRes.status === 403) {
      const errMsg = await readGithubError(putRes);
      throw new Error(
        `GitHub rejected menu save (${errMsg}). Please renew GITHUB_TOKEN with repo write access in Vercel.`,
      );
    }

    if (!putRes.ok) {
      const errMsg = await readGithubError(putRes);
      throw new Error(`Failed to save menu to GitHub (${errMsg}). Your change was not saved.`);
    }

    const result = (await putRes.json()) as { content?: { sha?: string } };
    memoryMenu = normalized;
    lastMenuFetchTime = Date.now();
    lastGithubEtag = result.content?.sha ? `"${result.content.sha}"` : null;
    return normalized;
  }

  throw new Error("Could not save menu due to concurrent edits. Please try again.");
}

export async function getMenu(): Promise<MenuCategory[]> {
  const menu = await loadMenuForRead();
  return JSON.parse(JSON.stringify(menu));
}

export async function saveCategory(input: { id?: string; name: string }): Promise<MenuCategory[]> {
  const name = input.name.trim().slice(0, 90);
  if (!name) throw new Error("Category name is required.");

  const message = input.id ? `Rename category "${name}" via Admin Studio` : `Add category "${name}" via Admin Studio`;
  return mutateMenu(message, (menu) => {
    if (input.id) {
      const existing = menu.find((c) => c.id === input.id || c.name === input.id);
      if (!existing) throw new Error("Category not found.");
      existing.name = name;
    } else {
      const id = `category-${Date.now()}`;
      const nextOrder = menu.length > 0 ? Math.max(...menu.map((c) => c.sortOrder)) + 1 : 0;
      menu.push({ id, name, sortOrder: nextOrder, items: [] });
    }
  });
}

export async function deleteCategory(id: string): Promise<MenuCategory[]> {
  return mutateMenu("Remove category via Admin Studio", (menu) => {
    const index = menu.findIndex((c) => c.id === id || c.name === id);
    if (index === -1) throw new Error("Category not found.");
    menu.splice(index, 1);
  });
}

export async function saveItem(input: {
  id?: string;
  categoryId: string;
  name: string;
  price: string;
  description: string;
  image: string;
  outOfStock?: boolean;
}): Promise<MenuCategory[]> {
  const name = input.name.trim().slice(0, 120);
  if (!name) throw new Error("Item name is required.");

  // Store newly uploaded photos as separate image files so menu-data.json stays small.
  const persistedImage = await persistUploadedImage(input.image);
  const message = input.id ? `Update item "${name}" via Admin Studio` : `Add item "${name}" via Admin Studio`;

  return mutateMenu(message, (menu) => {
    let category = menu.find((c) => c.id === input.categoryId || c.name === input.categoryId);
    if (!category && input.id) {
      category = menu.find((c) => c.items.some((i) => i.id === input.id));
    }
    if (!category) throw new Error("Category not found.");

    const values: MenuItem = {
      id: input.id || `item-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name,
      price: input.price.trim().slice(0, 32),
      description: input.description.trim().slice(0, 240),
      image: persistedImage,
      sortOrder: 0,
      outOfStock: Boolean(input.outOfStock),
    };

    if (input.id) {
      const itemIndex = category.items.findIndex((i) => i.id === input.id);
      if (itemIndex >= 0) {
        values.sortOrder = category.items[itemIndex].sortOrder;
        category.items[itemIndex] = values;
      } else {
        values.sortOrder = category.items.length;
        category.items.push(values);
      }
    } else {
      const nextOrder =
        category.items.length > 0 ? Math.max(...category.items.map((i) => i.sortOrder)) + 1 : 0;
      values.sortOrder = nextOrder;
      category.items.push(values);
    }
  });
}

export async function toggleStock(input: {
  id: string;
  categoryId: string;
  outOfStock: boolean;
}): Promise<MenuCategory[]> {
  return mutateMenu(
    `Mark item ${input.outOfStock ? "out of stock" : "in stock"} via Admin Studio`,
    (menu) => {
      let targetItem: MenuItem | null = null;
      const category = menu.find((c) => c.id === input.categoryId || c.name === input.categoryId);
      if (category) {
        targetItem = category.items.find((i) => i.id === input.id) || null;
      }
      if (!targetItem) {
        for (const cat of menu) {
          targetItem = cat.items.find((i) => i.id === input.id) || null;
          if (targetItem) break;
        }
      }
      if (!targetItem) throw new Error("Menu item not found.");
      targetItem.outOfStock = input.outOfStock;
    },
  );
}

export async function deleteItem(input: { id: string; categoryId: string }): Promise<MenuCategory[]> {
  return mutateMenu("Remove item via Admin Studio", (menu) => {
    const category = menu.find((c) => c.id === input.categoryId || c.name === input.categoryId);
    if (category) {
      category.items = category.items.filter((i) => i.id !== input.id);
    } else {
      for (const cat of menu) {
        cat.items = cat.items.filter((i) => i.id !== input.id);
      }
    }
  });
}
