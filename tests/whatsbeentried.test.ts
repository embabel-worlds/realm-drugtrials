import { describe, expect, it, vi } from "vitest";
import { detailsByNctIds, publicationsByPmid, searchByDisease } from "../wasm/handlers.ts";
import type { TrialContext } from "../wasm/handlers.ts";
import { normalizeStudy } from "../wasm/lib/normalize.ts";

/** What the host hands a function, with only the calls a test needs. */
const contextWith = (gateway: object): TrialContext => ({ gateway }) as TrialContext;

const ctStudy = (id: string) => ({ protocolSection: {
  identificationModule: { nctId: id, briefTitle: `Trial ${id}` },
  statusModule: { overallStatus: "RECRUITING", lastUpdatePostDateStruct: { date: "2026-07-20" } },
  designModule: { studyType: "INTERVENTIONAL", phases: ["PHASE2"] },
} });

describe("live adapter orchestration", () => {
  it("pages a disease query and returns explicit complete coverage", async () => {
    const searchStudies = vi.fn()
      .mockResolvedValueOnce({ studies: [ctStudy("NCT00000001")], totalCount: 2, nextPageToken: "next" })
      .mockResolvedValueOnce({ studies: [ctStudy("NCT00000002")] });
    const ctx = contextWith({ clinicalTrials: {
      getVersion: vi.fn().mockResolvedValue({ apiVersion: "2.0.5", dataTimestamp: "2026-07-24T09:00:05" }),
      searchStudies,
    } });
    const [run] = await searchByDisease({ queries: ["Long COVID"] }, ctx);
    expect(run.trials).toHaveLength(2);
    expect(run.coverage[0]).toMatchObject({ state: "COMPLETE", recordsFetched: 2, pagesFetched: 2 });
    expect(searchStudies).toHaveBeenNthCalledWith(2, expect.objectContaining({
      pageToken: "next", countTotal: false, fields: expect.stringContaining("HasResults"),
    }));
  });

  it("honours a caller-supplied sweep depth instead of a hardcoded cap", async () => {
    // Depth is CONFIG (the producer declares it), not a constant: 500 records was an
    // arbitrary ceiling nobody could reach. A capped sweep must still say so.
    const searchStudies = vi.fn()
      .mockResolvedValueOnce({ studies: [ctStudy("NCT00000001")], totalCount: 99, nextPageToken: "p2" })
      .mockResolvedValueOnce({ studies: [ctStudy("NCT00000002")], nextPageToken: "p3" });
    const ctx = contextWith({ clinicalTrials: {
      getVersion: vi.fn().mockResolvedValue({ apiVersion: "2.0.5", dataTimestamp: "2026-07-24T09:00:05" }),
      searchStudies,
    } });

    const [run] = await searchByDisease({ queries: ["Long COVID"], pageSize: 25, maxPages: 2 }, ctx);

    expect(searchStudies).toHaveBeenCalledTimes(2);
    expect(searchStudies).toHaveBeenNthCalledWith(1, expect.objectContaining({ pageSize: 25 }));
    expect(run.capped).toBe(true);
    expect(run.coverage[0]).toMatchObject({ state: "PARTIAL_PAGE_CAP", pagesFetched: 2, recordsFetched: 2, sourceTotal: 99 });
    expect(run.coverage[0]!.detail).toContain("Read 2 of 99 matching trials");
  });

  it("reads as many trials as a large page size asks for, in small requests", async () => {
    // 99999 is over what the source accepts, 1000, so one page of it is ten requests of 100.
    const searchStudies = vi.fn().mockResolvedValue({ studies: [ctStudy("NCT00000001")], totalCount: 5000, nextPageToken: "more" });
    const ctx = contextWith({ clinicalTrials: {
      getVersion: vi.fn().mockResolvedValue({ apiVersion: "2.0.5", dataTimestamp: "2026-07-24T09:00:05" }),
      searchStudies,
    } });

    await searchByDisease({ queries: ["Long COVID"], pageSize: 99999, maxPages: 1 }, ctx);

    expect(searchStudies).toHaveBeenCalledTimes(10);
    expect(searchStudies).toHaveBeenNthCalledWith(1, expect.objectContaining({ pageSize: 100 }));
  });

  it("deduplicates selected ids and fetches them in one registry call", async () => {
    const searchStudies = vi.fn().mockResolvedValue({ studies: [ctStudy("NCT00000001"), ctStudy("NCT00000002")] });
    const ctx = contextWith({ clinicalTrials: { searchStudies } });
    const detail = await detailsByNctIds({ nctIds: ["nct00000001", "NCT00000001", "NCT00000002"] }, ctx);
    expect(detail).toHaveLength(2);
    expect(searchStudies).toHaveBeenCalledOnce();
    expect(searchStudies).toHaveBeenCalledWith(expect.objectContaining({ "filter.ids": "NCT00000001,NCT00000002" }));
  });

  it("resolves many PMIDs in one ESummary call", async () => {
    const summarizePubmed = vi.fn().mockResolvedValue({ result: {
      uids: ["1", "2"], "1": { title: "One" }, "2": { title: "Two" },
    } });
    const ctx = contextWith({ pubmed: { summarizePubmed } });
    const publications = await publicationsByPmid({ pmids: ["1", "2", "2"] }, ctx);
    expect(publications).toHaveLength(2);
    expect(summarizePubmed).toHaveBeenCalledOnce();
    expect(summarizePubmed).toHaveBeenCalledWith(expect.objectContaining({ id: "1,2" }));
  });

  it("propagates a registry error instead of returning a false empty", async () => {
    const ctx = contextWith({ clinicalTrials: {
      getVersion: vi.fn().mockResolvedValue({ dataTimestamp: "2026-07-24" }),
      searchStudies: vi.fn().mockRejectedValue(new Error("429")),
    } });
    await expect(searchByDisease({ queries: ["Long COVID"] }, ctx)).rejects.toThrow("429");
  });

  it("propagates a failed detail or publication call too", async () => {
    const ctx = contextWith({
      clinicalTrials: { searchStudies: vi.fn().mockRejectedValue(new Error("502")) },
      pubmed: { summarizePubmed: vi.fn().mockRejectedValue(new Error("429")) },
    });
    await expect(detailsByNctIds({ nctIds: ["NCT00000001"] }, ctx)).rejects.toThrow("502");
    await expect(publicationsByPmid({ pmids: ["1"] }, ctx)).rejects.toThrow("429");
  });

  it("returns one run for each distinct query, in order", async () => {
    const searchStudies = vi.fn().mockResolvedValue({ studies: [], totalCount: 0 });
    const ctx = contextWith({ clinicalTrials: { getVersion: vi.fn().mockResolvedValue({}), searchStudies } });
    const runs = await searchByDisease({ queries: [" Asthma ", "Asthma", "", "Lupus"] }, ctx);
    expect(runs.map((run) => run.scopeQuery)).toEqual(["Asthma", "Lupus"]);
    expect(searchStudies).toHaveBeenCalledTimes(2);
  });

  it("asks for more than 100 trials in chunks, and returns them all", async () => {
    const searchStudies = vi.fn(async (args: { "filter.ids": string }) =>
      ({ studies: args["filter.ids"].split(",").map(ctStudy) }));
    const nctIds = Array.from({ length: 101 }, (_, i) => `NCT${String(i).padStart(8, "0")}`);
    const detail = await detailsByNctIds({ nctIds }, contextWith({ clinicalTrials: { searchStudies } }));
    expect(detail.map((d) => d.nctId)).toEqual(nctIds);
    expect(searchStudies.mock.calls.map(([args]) => args["filter.ids"].split(",").length)).toEqual([100, 1]);
  });

  it("sends PubMed at most 200 ids", async () => {
    const summarizePubmed = vi.fn().mockResolvedValue({ result: { uids: [] } });
    const pmids = Array.from({ length: 201 }, (_, i) => String(i + 1));
    await publicationsByPmid({ pmids }, contextWith({ pubmed: { summarizePubmed } }));
    expect(summarizePubmed.mock.calls[0]![0].id.split(",")).toEqual(pmids.slice(0, 200));
  });

  it("makes no call when every id is blank", async () => {
    const searchStudies = vi.fn();
    const summarizePubmed = vi.fn();
    const ctx = contextWith({ clinicalTrials: { searchStudies }, pubmed: { summarizePubmed } });
    expect(await detailsByNctIds({ nctIds: [" "] }, ctx)).toEqual([]);
    expect(await publicationsByPmid({ pmids: [" "] }, ctx)).toEqual([]);
    expect(searchStudies).not.toHaveBeenCalled();
    expect(summarizePubmed).not.toHaveBeenCalled();
  });
});

describe("filters pushed to the registry", () => {
  const gateway = (searchStudies: ReturnType<typeof vi.fn>) =>
    contextWith({ clinicalTrials: {
      getVersion: vi.fn().mockResolvedValue({ apiVersion: "2.0.5", dataTimestamp: "2026-07-24T09:00:05" }),
      searchStudies,
    } });

  it("sends a rendered filter as query.term, and records it as coverage", async () => {
    // A filtered count is not a total. If coverage doesn't say what was scoped at the source, "113
    // trials" reads as the whole landscape rather than the recruiting slice of it.
    const searchStudies = vi.fn().mockResolvedValue({ studies: [ctStudy("NCT1")], totalCount: 1 });
    const [run] = await searchByDisease({
      queries: ["Long COVID"],
      sourceFilters: "AREA[OverallStatus]RECRUITING",
    }, gateway(searchStudies));

    expect(searchStudies).toHaveBeenCalledWith(expect.objectContaining({
      "query.term": "AREA[OverallStatus]RECRUITING",
    }));
    expect(run.coverage[0].sourceFilters).toBe("AREA[OverallStatus]RECRUITING");
  });

  it("omits query.term entirely when nothing was pushable", async () => {
    // Not the same as sending an empty term: an empty Essie expression is a syntax error at the
    // registry, which would turn "no filter" into "no results".
    const searchStudies = vi.fn().mockResolvedValue({ studies: [ctStudy("NCT1")] });
    const [run] = await searchByDisease({ queries: ["Long COVID"] }, gateway(searchStudies));

    expect(searchStudies).toHaveBeenCalledWith(expect.not.objectContaining({ "query.term": expect.anything() }));
    expect(run.coverage[0].sourceFilters).toBeUndefined();
  });

  it("treats an unsubstituted placeholder as no filter rather than a search term", async () => {
    // If the slot is never filled the literal "{filters}" would otherwise be sent to the registry as
    // text to match, quietly returning nothing at all.
    const searchStudies = vi.fn().mockResolvedValue({ studies: [ctStudy("NCT1")] });
    await searchByDisease({ queries: ["Long COVID"], sourceFilters: "{filters}" }, gateway(searchStudies));

    expect(searchStudies).toHaveBeenCalledWith(expect.not.objectContaining({ "query.term": expect.anything() }));
  });
});

describe("who may enrol", () => {
  const withSex = (sex?: string) => normalizeStudy({
    protocolSection: {
      identificationModule: { nctId: "NCT1", briefTitle: "t" },
      ...(sex ? { eligibilityModule: { sex } } : {}),
    },
  })!;

  it("treats a trial open to all as open to both", () => {
    // The defect this pins: filtering on sex = 'MALE' finds only male-ONLY trials — 3 of 723 for one
    // condition where 113 are actually open to men. "Open to men" showing almost nothing is a wrong
    // answer wearing the costume of an empty one.
    expect(withSex("ALL").openTo).toEqual(["MALE", "FEMALE"]);
  });

  it("keeps a single-sex trial single-sex", () => {
    expect(withSex("MALE").openTo).toEqual(["MALE"]);
    expect(withSex("FEMALE").openTo).toEqual(["FEMALE"]);
  });

  it("claims nothing when the registry states nothing", () => {
    expect(withSex().openTo).toEqual([]);
    expect(withSex().sex).toBeUndefined();
  });
});
