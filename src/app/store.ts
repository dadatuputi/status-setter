/**
 * KV layout:
 *   p:<user id>     the person's record (JSON)
 *   h:<sha256>      user id for a webhook secret
 *   bot             the bot token from the workspace install, encrypted
 * A record is written only when it changed: the free plan allows 1,000 writes a day.
 */
import type { Person } from "../core/person.ts";

export class Store {
  kv: KVNamespace;
  constructor(kv: KVNamespace) {
    this.kv = kv;
  }

  async get(id: string): Promise<{ person: Person; before: string } | null> {
    const raw = await this.kv.get(`p:${id}`);
    return raw ? { person: JSON.parse(raw) as Person, before: raw } : null;
  }

  /** Writes the record unless it is unchanged. Returns whether it wrote. */
  async put(person: Person, before: string | null): Promise<boolean> {
    const raw = JSON.stringify(person);
    if (raw === before) return false;
    await this.kv.put(`p:${person.id}`, raw);
    return true;
  }

  /** Everyone with a record, listed from the keys: a shared list could lose a person to two writers at once. */
  async people(): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.kv.list({ prefix: "p:", cursor });
      ids.push(...page.keys.map((k) => k.name.slice(2)));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return ids;
  }

  async remove(person: Person): Promise<void> {
    if (person.hookHash) await this.kv.delete(`h:${person.hookHash}`);
    await this.kv.delete(`p:${person.id}`);
  }

  hookUser(hash: string): Promise<string | null> {
    return this.kv.get(`h:${hash}`);
  }

  async setHook(id: string, oldHash: string | null, newHash: string): Promise<void> {
    if (oldHash) await this.kv.delete(`h:${oldHash}`);
    await this.kv.put(`h:${newHash}`, id);
  }

  bot(): Promise<string | null> {
    return this.kv.get("bot");
  }

  setBot(enc: string): Promise<void> {
    return this.kv.put("bot", enc);
  }
}
