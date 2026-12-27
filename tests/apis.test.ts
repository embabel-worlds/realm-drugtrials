import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detailsByNctIds, publicationsByPmid, searchByDisease } from "../wasm/handlers.ts";
import type { TrialContext } from "../wasm/handlers.ts";

const read = (file: string): string => readFileSync(new URL(`../apis/${file}`, import.meta.url), "utf8");

/** The `operation-ids` listed for one API in apis/apis.yml. */
function listed(api: string): string[] {
  const entry = read("apis.yml").split(/^- /m).find((text) => text.includes(`\n  name: ${api}\n`)) ?? "";
  const ids = /^  operation-ids:\n((?:    - .*\n)+)/m.exec(entry)?.[1] ?? "";
  return [...ids.matchAll(/^    - (\w+)/gm)].map(([, id]) => id!);
}

// The host lets a function call only the operations apis.yml lists, and a mocked gateway answers any call,
// so nothing else here notices an operation the functions call and the host would refuse.
describe("apis/apis.yml", () => {
  it("lists every operation the functions call", async () => {
    const called = { clinicalTrials: new Set<string>(), pubmed: new Set<string>() };
    const recording = (calls: Set<string>) => new Proxy({}, {
      get: (_target, operation) => async () => {
        calls.add(String(operation));
        return {};
      },
    });
    const ctx = { gateway: {
      clinicalTrials: recording(called.clinicalTrials),
      pubmed: recording(called.pubmed),
    } } as TrialContext;
    await searchByDisease({ queries: ["Long COVID"] }, ctx);
    await detailsByNctIds({ nctIds: ["NCT00000001"] }, ctx);
    await publicationsByPmid({ pmids: ["1"] }, ctx);

    expect([...called.clinicalTrials].sort()).toEqual(["getVersion", "searchStudies"]);
    expect([...called.pubmed]).toEqual(["summarizePubmed"]);
    expect(listed("clinical_trials")).toEqual(expect.arrayContaining([...called.clinicalTrials]));
    expect(listed("pubmed")).toEqual(expect.arrayContaining([...called.pubmed]));
  });

  it.each([
    ["clinical_trials", "clinicaltrials-v2.yml"],
    ["pubmed", "ncbi-eutils.yml"],
  ])("lists only operations the %s file defines", (api, file) => {
    const defined = [...read(file).matchAll(/^\s+operationId: (\w+)$/gm)].map(([, id]) => id);
    expect(defined).toEqual(expect.arrayContaining(listed(api)));
  });
});
