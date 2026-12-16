import path from "node:path";
import { diskRead, diskWrite } from "./diskStore.js";
import type { WatchDetail } from "./parsers/detail.js";

type Observation = { amount: number; currency: string; firstSeen: string; lastSeen: string; checks: number };
const forever = Number.MAX_SAFE_INTEGER / 1000;

export class PriceHistory {
  constructor(private dir: string) {}
  private file(id: string) {
    if (!/^\d+$/.test(id)) throw Error("Invalid listing id");
    return path.join(this.dir, "chrono24-price-history", id + ".json");
  }
  read(id: string): Observation[] {
    return diskRead<Observation[]>(this.file(id), "prices", forever)?.value ?? [];
  }
  observe(id: string, price: WatchDetail["originalPrice"], at = new Date()) {
    if (!price) return;
    const records = this.read(id);
    const last = records.at(-1);
    const stamp = at.toISOString();
    if (last && stamp <= last.lastSeen) return;
    if (last && last.currency === price.currency && last.amount === price.amount) {
      last.lastSeen = stamp;
      last.checks++;
    } else {
      records.push({ ...price, firstSeen: stamp, lastSeen: stamp, checks: 1 });
    }
    diskWrite(this.file(id), "prices", records.slice(-100), forever);
  }
  describe(id: string) {
    const records = this.read(id);
    const observations = records.map((item, i) => {
      const prev = records[i - 1];
      const changePct =
        prev?.currency === item.currency ? Math.round((item.amount / prev.amount - 1) * 10000) / 100 : null;
      return { ...item, changePct };
    });
    return {
      id,
      observations,
      drops: observations.filter((o) => o.changePct !== null && o.changePct < 0).length,
      note: "Observed seller asking prices only. Consecutive identical prices are combined. Currency changes start a new comparison.",
    };
  }
}
