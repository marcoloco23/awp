import Fuse from "fuse.js";
import { AWP_VERSION, MEMORY_DIR } from "@agent-workspace/core";
import type { MemoryDailyFrontmatter, MemoryEntry } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import { requireWorkspaceRoot } from "../lib/cli-utils.js";

function todayDate(): string {
  return new Date().toISOString().split("T")[0];
}

function currentTime(): string {
  return new Date().toTimeString().slice(0, 5);
}

/**
 * Append a daily memory entry via `SocietyStore`.
 */
export async function memoryLogCommand(message: string, options: { tags?: string }): Promise<void> {
  const root = await requireWorkspaceRoot();
  const date = todayDate();
  const time = currentTime();
  const key = `${MEMORY_DIR}/${date}.md`;
  const tags = options.tags ? options.tags.split(",").map((t) => t.trim()) : [];

  const entry: MemoryEntry = {
    time,
    content: message,
    ...(tags.length ? { tags } : {}),
  };

  await withWorkspaceStore(
    root,
    async (store) => {
      const existing = await store.documents.get(key);
      const tagStr = tags.length ? ` [${tags.join(", ")}]` : "";
      const line = `- **${entry.time}** — ${message}${tagStr}\n`;
      const nowIso = new Date().toISOString();

      if (existing) {
        const fm = existing.frontmatter as unknown as MemoryDailyFrontmatter;
        const entries = [...(fm.entries || []), entry];
        await store.documents.upsert({
          key,
          docType: "memory-daily",
          frontmatter: { ...existing.frontmatter, entries },
          body: existing.body + line,
          updatedAt: nowIso,
        });
      } else {
        await store.documents.upsert({
          key,
          docType: "memory-daily",
          frontmatter: {
            awp: AWP_VERSION,
            type: "memory-daily",
            date,
            entries: [entry],
          },
          body: `\n# ${date}\n\n${line}`,
          updatedAt: nowIso,
        });
      }
    },
    { mutate: true, sections: ["memory"] }
  );

  console.log(`Logged to memory/${date}.md at ${entry.time}`);
}

/** Search options for memory search */
export interface MemorySearchOptions {
  from?: string;
  to?: string;
  tag?: string;
  fuzzy?: boolean;
  limit?: string;
}

interface SearchableEntry {
  date: string;
  time?: string;
  content: string;
  tags?: string[];
}

/**
 * Search memory entries with optional fuzzy matching and date filtering.
 */
export async function memorySearchCommand(
  query: string,
  options: MemorySearchOptions = {}
): Promise<void> {
  const root = await requireWorkspaceRoot();
  const { from, to, tag, fuzzy = false, limit } = options;
  const maxResults = limit ? parseInt(limit, 10) : undefined;

  const docs = await withWorkspaceStore(
    root,
    (store) => store.documents.list(`${MEMORY_DIR}/`),
    { sections: ["memory"] }
  );

  if (docs.length === 0) {
    console.log("No memory directory found.");
    return;
  }

  let filteredDocs = [...docs].sort((a, b) => b.key.localeCompare(a.key));
  const dateOfKey = (key: string) => key.slice(`${MEMORY_DIR}/`.length).replace(/\.md$/, "");
  if (from) filteredDocs = filteredDocs.filter((d) => dateOfKey(d.key) >= from);
  if (to) filteredDocs = filteredDocs.filter((d) => dateOfKey(d.key) <= to);

  const allEntries: SearchableEntry[] = [];
  for (const doc of filteredDocs) {
    const fm = doc.frontmatter as unknown as MemoryDailyFrontmatter;
    const entries = fm.entries || [];
    const date = fm.date || dateOfKey(doc.key);

    for (const e of entries) {
      if (tag && (!e.tags || !e.tags.some((t) => t.toLowerCase().includes(tag.toLowerCase())))) {
        continue;
      }
      allEntries.push({
        date,
        time: e.time,
        content: e.content,
        tags: e.tags,
      });
    }
  }

  if (allEntries.length === 0) {
    console.log("No memory entries found matching filters.");
    return;
  }

  let results: SearchableEntry[];
  if (fuzzy) {
    const fuse = new Fuse(allEntries, {
      keys: ["content", "tags"],
      threshold: 0.4,
      includeScore: true,
    });
    results = fuse.search(query).map((r) => r.item);
  } else {
    const queryLower = query.toLowerCase();
    results = allEntries.filter(
      (e) =>
        e.content.toLowerCase().includes(queryLower) ||
        (e.tags && e.tags.some((t) => t.toLowerCase().includes(queryLower)))
    );
  }

  if (maxResults && results.length > maxResults) {
    results = results.slice(0, maxResults);
  }

  if (results.length === 0) {
    console.log(`No memory entries matching "${query}".`);
    return;
  }

  const byDate = new Map<string, SearchableEntry[]>();
  for (const r of results) {
    const existing = byDate.get(r.date) || [];
    existing.push(r);
    byDate.set(r.date, existing);
  }

  for (const [date, entries] of byDate) {
    console.log(`\n${date}:`);
    for (const e of entries) {
      const tagStr = e.tags?.length ? ` [${e.tags.join(", ")}]` : "";
      console.log(`  ${e.time || "??:??"} — ${e.content}${tagStr}`);
    }
  }

  console.log(`\n${results.length} matching entries found.`);
}
