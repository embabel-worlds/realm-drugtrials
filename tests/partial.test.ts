/*
 * The host refuses a function result over 1 MiB and stops a call after 90 seconds. A search too broad for
 * that has to return the trials that fit and say what is missing, whatever limit it met.
 */
import { describe, expect, it, vi } from "vitest";
import { searchByDisease } from "../wasm/handlers.ts";
import type { TrialContext, TrialSearchRunRecord } from "../wasm/handlers.ts";

const HOST_RESULT_BYTES = 1_048_576;

type Search = { "query.cond": string; pageSize: number; pageToken?: string; sort?: string };

/** A registry holding `totals[query]` trials with titles of `title` and `sites` sites each. */
function registry(totals: Record<string, number>, { title = "Trial", sites = 0, tokenAfterFullPage = false } = {}) {
  const searchStudies = vi.fn(async (args: Search) => {
    const total = totals[args["query.cond"]]!;
    const from = Number(args.pageToken ?? 0);
    const to = Math.min(from + args.pageSize, total);
    return {
      studies: Array.from({ length: to - from }, (_, i) => ({ protocolSection: {
        identificationModule: { nctId: `NCT${String(from + i).padStart(8, "0")}`, briefTitle: title },
        // One name for every site, as some sponsors register them: much to read, little to return.
        contactsLocationsModule: { locations: Array(sites).fill({ facility: "Research Site", country: "Japan" }) },
      } })),
      ...(args.pageToken ? {} : { totalCount: total }),
      ...(to < total || (tokenAfterFullPage && to - from === args.pageSize) ? { nextPageToken: String(to) } : {}),
    };
  });
  const getVersion = async () => ({ dataTimestamp: "2026-07-24T09:00:05" });
  return { searchStudies, ctx: { gateway: { clinicalTrials: { getVersion, searchStudies } } } as unknown as TrialContext };
}

const bytes = (runs: TrialSearchRunRecord[]): number => Buffer.byteLength(JSON.stringify(runs), "utf8");
const ids = (run: TrialSearchRunRecord): string[] => run.trials.map((t) => t.nctId);
const firstIds = (count: number): string[] => Array.from({ length: count }, (_, i) => `NCT${String(i).padStart(8, "0")}`);

describe("a search within the limits", () => {
  it("returns every trial, marked complete, asking for the newest updated first", async () => {
    const { ctx, searchStudies } = registry({ Asthma: 683 });
    const [run] = await searchByDisease({ queries: ["Asthma"] }, ctx);
    expect(ids(run!)).toEqual(firstIds(683));
    expect(run).toMatchObject({ capped: false, sourceTotal: 683, recordsFetched: 683, pagesFetched: 7 });
    expect(run!.coverage[0]).toMatchObject({ state: "COMPLETE", sourceTotal: 683, recordsFetched: 683 });
    expect(searchStudies.mock.calls.map(([args]) => args.sort)).toEqual(Array(7).fill("LastUpdatePostDate:desc"));
  });
});

describe("a search that ends exactly at a limit", () => {
  // The registry gives a next-page token after a last page that is exactly full, and an empty page for it.
  it("is complete, with nothing said to be missing", async () => {
    const { ctx, searchStudies } = registry({ Asthma: 50 }, { tokenAfterFullPage: true });
    const [run] = await searchByDisease({ queries: ["Asthma"], pageSize: 25, maxPages: 2 }, ctx);
    expect(run).toMatchObject({ capped: false, sourceTotal: 50, recordsFetched: 50 });
    expect(run!.coverage[0]!.state).toBe("COMPLETE");
    expect(searchStudies).toHaveBeenCalledTimes(2);
  });
});

describe("a search whose total the registry does not report", () => {
  const untotalled = (total: number) => {
    const { ctx, searchStudies } = registry({ Asthma: total });
    const search = searchStudies.getMockImplementation()!;
    searchStudies.mockImplementation(async (args) => ({ ...await search(args), totalCount: undefined }) as never);
    return ctx;
  };

  it("reads to the last page", async () => {
    const [run] = await searchByDisease({ queries: ["Asthma"] }, untotalled(250));
    expect(run).toMatchObject({ capped: false, recordsFetched: 250, sourceTotal: undefined });
    expect(run!.coverage[0]!.state).toBe("COMPLETE");
  });

  it("says there are more when it stops early, without a number", async () => {
    const [run] = await searchByDisease({ queries: ["Asthma"], maxPages: 2 }, untotalled(250));
    expect(run!.coverage[0]).toMatchObject({ state: "PARTIAL_PAGE_CAP", recordsFetched: 200 });
    expect(run!.coverage[0]!.detail).toBe(
      "Read 200 matching trials, the most recently updated first. It stopped at the page limit it was given. " +
      "The registry has more matching trials. Narrow the search to see more of them.",
    );
  });
});

describe("a search over the size limit", () => {
  // Three bytes a character: counted as characters, this would pass the limit three times over.
  const title = "乳".repeat(1_000);

  it("returns the leading trials that fit in UTF-8 bytes, and the exact numbers", async () => {
    const { ctx, searchStudies } = registry({ Cancer: 17_134 }, { title });
    const [run] = await searchByDisease({ queries: ["Cancer"] }, ctx);
    const read = run!.trials.length;

    expect(bytes([run!])).toBeLessThanOrEqual(950_000);
    expect(bytes([run!])).toBeGreaterThan(940_000);
    expect(ids(run!)).toEqual(firstIds(read));
    expect(run).toMatchObject({ capped: true, sourceTotal: 17_134, recordsFetched: read });
    expect(run!.coverage[0]).toMatchObject({ state: "PARTIAL_LIMIT", sourceTotal: 17_134, recordsFetched: read });
    expect(run!.coverage[0]!.detail).toBe(
      `Read ${read} of 17,134 matching trials, the most recently updated first. That is all that fits in one answer. ` +
      `${(17_134 - read).toLocaleString("en-US")} matching trials are not included. Narrow the search to see more of them.`,
    );
    // It asks for no more than fits once it knows how large these trials are.
    const asked = searchStudies.mock.calls.map(([args]) => args.pageSize);
    expect(asked).toHaveLength(run!.pagesFetched);
    expect(asked[0]).toBe(100);
    expect(asked.reduce((sum, size) => sum + size)).toBeLessThanOrEqual(read + 1);
  });

  it("shares the size between queries, and passes on what a small one leaves", async () => {
    const { ctx } = registry({ Rare: 3, Cancer: 17_134, Diabetes: 24_808 }, { title });
    const runs = await searchByDisease({ queries: ["Rare", "Cancer", "Diabetes"] }, ctx);
    const [rare, cancer, diabetes] = runs;

    expect(bytes(runs)).toBeLessThanOrEqual(950_000);
    expect(bytes(runs)).toBeGreaterThan(930_000);
    expect(rare!.coverage[0]).toMatchObject({ state: "COMPLETE", recordsFetched: 3, sourceTotal: 3 });
    expect(cancer!.coverage[0]).toMatchObject({ state: "PARTIAL_LIMIT", sourceTotal: 17_134 });
    expect(diabetes!.coverage[0]).toMatchObject({ state: "PARTIAL_LIMIT", sourceTotal: 24_808 });
    expect(Math.abs(cancer!.trials.length - diabetes!.trials.length)).toBeLessThanOrEqual(2);
  });

  it("leaves room for long multi-byte queries, which their run ids repeat percent-encoded", async () => {
    const queries = Array.from({ length: 12 }, (_, i) => `${i} ${"ménière’s 😀 ".repeat(100)}`.trim());
    const { ctx } = registry(Object.fromEntries(queries.map((q) => [q, 9_000])), { title });
    const runs = await searchByDisease({ queries, sourceFilters: `AREA[LocationCountry]"${"é".repeat(500)}"` }, ctx);
    expect(bytes(runs)).toBeLessThanOrEqual(950_000);
    expect(runs.map((run) => run.scopeQuery)).toEqual(queries);
    expect(runs.every((run) => run.trials.length > 0 && run.sourceTotal === 9_000)).toBe(true);
  });
});

describe("a search over the reading limit, which stands in for time", () => {
  // A request for 100 trials of 76 sites is estimated at 750,000 bytes, a quarter of what one call may read.
  it("asks for no page that would pass the limit", async () => {
    const { ctx, searchStudies } = registry({ Cancer: 5_000 }, { sites: 76 });
    const [run] = await searchByDisease({ queries: ["Cancer"] }, ctx);
    expect(searchStudies).toHaveBeenCalledTimes(4);
    expect(ids(run!)).toEqual(firstIds(400));
    expect(run!.coverage[0]).toMatchObject({ state: "PARTIAL_LIMIT", sourceTotal: 5_000, recordsFetched: 400, pagesFetched: 4 });
    expect(run!.coverage[0]!.detail).toBe(
      "Read 400 of 5,000 matching trials, the most recently updated first. Reading more would take too long for one answer. " +
      "4,600 matching trials are not included. Narrow the search to see more of them.",
    );
  });

  it("gives each query its turn", async () => {
    const { ctx } = registry({ Cancer: 5_000, Diabetes: 5_000, Asthma: 5_000 }, { sites: 76 });
    const runs = await searchByDisease({ queries: ["Cancer", "Diabetes", "Asthma"] }, ctx);
    expect(runs.map((run) => run.recordsFetched)).toEqual([100, 100, 150]);
  });

  // Each request takes about 0.3 seconds however little it reads, so 100 of them take a third of the 90.
  it("keeps many queries near 100 requests, every one of them read", async () => {
    const queries = Array.from({ length: 50 }, (_, i) => `Disease ${i}`);
    const { ctx, searchStudies } = registry(Object.fromEntries(queries.map((q) => [q, 5_000])));
    const runs = await searchByDisease({ queries }, ctx);
    expect(searchStudies.mock.calls.length).toBeLessThanOrEqual(100);
    expect(runs.every((run) => run.recordsFetched > 0 && run.coverage[0]!.state === "PARTIAL_LIMIT")).toBe(true);
  });

  it("stops under the 256 calls the host allows when there are more queries than that", async () => {
    const queries = Array.from({ length: 300 }, (_, i) => `Disease ${i}`);
    const { ctx, searchStudies } = registry(Object.fromEntries(queries.map((q) => [q, 5_000])));
    const runs = await searchByDisease({ queries }, ctx);
    expect(searchStudies.mock.calls.length).toBeLessThanOrEqual(100);
    expect(bytes(runs)).toBeLessThanOrEqual(950_000);
    expect(runs.at(-1)!.coverage[0]!.detail).toMatch(/^This search was not read/);
  });

  it("passes on the reading that small queries leave", async () => {
    const rare = Array.from({ length: 9 }, (_, i) => `Rare ${i}`);
    const { ctx } = registry({ ...Object.fromEntries(rare.map((q) => [q, 3])), Cancer: 17_134 }, { title: "x".repeat(1_000) });
    const runs = await searchByDisease({ queries: [...rare, "Cancer"] }, ctx);
    expect(runs.slice(0, -1).every((run) => run.coverage[0]!.state === "COMPLETE")).toBe(true);
    expect(runs.at(-1)!.coverage[0]!.detail).toContain("That is all that fits in one answer.");
    expect(bytes(runs)).toBeGreaterThan(900_000);
  });

  it("says so when a query was never reached", async () => {
    const { ctx } = registry({ Cancer: 5_000, Diabetes: 5_000, Asthma: 5_000 }, { sites: 600 });
    const runs = await searchByDisease({ queries: ["Cancer", "Diabetes", "Asthma"] }, ctx);
    expect(runs.map((run) => run.recordsFetched)).toEqual([50, 50, 0]);
    expect(runs[2]).toMatchObject({ capped: true, trials: [] });
    expect(runs[2]!.coverage[0]).toMatchObject({ state: "PARTIAL_LIMIT", recordsFetched: 0, pagesFetched: 0 });
    expect(runs[2]!.coverage[0]!.detail).toMatch(/^This search was not read/);
  });
});

it("keeps its own size limit under the host's", async () => {
  const { ctx } = registry({ Cancer: 17_134 }, { title: "x".repeat(60_000) });
  expect(bytes(await searchByDisease({ queries: ["Cancer"] }, ctx))).toBeLessThan(HOST_RESULT_BYTES);
});
