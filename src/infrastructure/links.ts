import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * The links shown in the "Projects live" tab: deployed apps and profile pages.
 * They are the user's own data, kept in data/links.json (not versioned), and
 * edited from the board. The whole list is validated and replaced on every save.
 */

export interface Link { name: string; url: string }
export interface Links {
  /** Deployed apps and external projects. */
  projects: Link[];
  /** GitHub, LinkedIn and other pages about the person. */
  profiles: Link[];
}

export const MAX_LINKS = 50;
export const MAX_NAME = 60;
export const MAX_URL = 500;
const GROUPS = ['projects', 'profiles'] as const;

/** A link the user typed that cannot be saved; the message says which one and why. */
export class LinksError extends Error {}

function parseLink(raw: unknown, label: string): Link {
  const item = (raw ?? {}) as Record<string, unknown>;
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  const url = typeof item.url === 'string' ? item.url.trim() : '';
  if (!name) throw new LinksError(`${label}: the name is empty.`);
  if (name.length > MAX_NAME) throw new LinksError(`${label}: the name is longer than ${MAX_NAME} characters.`);
  if (url.length > MAX_URL) throw new LinksError(`${label}: the address is longer than ${MAX_URL} characters.`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new LinksError(`${label}: "${url}" is not a full address, e.g. https://example.com.`);
  }
  // Only web addresses: a javascript: or data: link must never reach an href.
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new LinksError(`${label}: the address must start with https:// or http://.`);
  }
  return { name, url };
}

/** Checks a list of links from the board and returns it trimmed and normalized. */
export function parseLinks(input: unknown): Links {
  const raw = (input ?? {}) as Record<string, unknown>;
  const out: Links = { projects: [], profiles: [] };
  for (const group of GROUPS) {
    const list = raw[group] ?? [];
    if (!Array.isArray(list)) throw new LinksError(`"${group}" must be a list.`);
    if (list.length > MAX_LINKS) throw new LinksError(`At most ${MAX_LINKS} links per section.`);
    out[group] = list.map((item, i) => parseLink(item, `${group === 'projects' ? 'Project' : 'Profile'} ${i + 1}`));
  }
  return out;
}

/** The links saved in a JSON file. A missing or corrupt file means no links. */
export class LinksStore {
  private readonly file: string;
  private links: Links;

  constructor(file: string) {
    this.file = file;
    this.links = this.load();
  }

  private load(): Links {
    try {
      return parseLinks(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      return { projects: [], profiles: [] };
    }
  }

  get(): Links {
    return this.links;
  }

  /** Replaces all the links. Nothing is written if any of them is invalid. */
  save(input: unknown): Links {
    const next = parseLinks(input);
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(next, null, 2)}\n`);
    this.links = next;
    return next;
  }
}
