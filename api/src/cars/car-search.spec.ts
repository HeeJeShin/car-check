import { afterEach, describe, expect, it, vi } from "vitest";
import { GENESIS_MODELS } from "../../prisma/seed-data/genesis";
import { HYUNDAI_MODELS } from "../../prisma/seed-data/hyundai";
import { IMPORT_MODELS } from "../../prisma/seed-data/imports";
import { KIA_MODELS } from "../../prisma/seed-data/kia";
import type { PrismaService } from "../prisma/prisma.service";
import { CarSearch, CarSearchRow } from "./car-search";
import { CarsService } from "./cars.service";

type Row = CarSearchRow & { _count?: unknown };

/** 시드 데이터 + seed.ts에 직접 있는 투싼 두 세대. id는 1부터 차례로 */
const SEED: Row[] = [
  { maker: "현대", name: "투싼", displayName: "투싼ix", generation: "LM", yearFrom: 2009, yearTo: 2015, aliases: ["투싼ix", "ix35", "tucson"] },
  { maker: "현대", name: "투싼", displayName: "올 뉴 투싼", generation: "TL", yearFrom: 2015, yearTo: 2018, aliases: ["올뉴투싼", "tucson"] },
  ...[...HYUNDAI_MODELS, ...KIA_MODELS, ...GENESIS_MODELS, ...IMPORT_MODELS].map((m) => ({
    maker: m.maker, name: m.name, displayName: m.displayName, generation: m.generation, yearFrom: m.yearFrom, yearTo: m.yearTo, aliases: m.aliases,
  })),
].map((r, i) => ({ id: i + 1, ...r }));

/** Prisma 대신 쓰는 가짜. 이 검색이 쓰는 조건(id gt·in, take)만 흉내 냅니다 */
function fakePrisma(rows: Row[]) {
  const findMany = vi.fn(async (args: { where: { id: { gt?: number; in?: number[] } }; take?: number }) => {
    const { gt, in: ids } = args.where.id;
    const out = rows
      .filter((r) => (gt === undefined || r.id > gt) && (ids === undefined || ids.includes(r.id)))
      .sort((a, b) => a.id - b.id)
      .map((r) => ({ ...r, _count: { issues: 0 } }));
    return args.take === undefined ? out.reverse() : out.slice(0, args.take); // in 조회는 일부러 순서를 섞어 돌려줍니다
  });
  const findUnique = vi.fn(async ({ where }: { where: { id: number } }) => rows.find((r) => r.id === where.id) ?? null);
  return { carModel: { findMany, findUnique } };
}

const names = (rows: { displayName: string }[]) => rows.map((r) => r.displayName);

describe("차종 검색 (메모리 색인)", () => {
  const service = () => new CarsService(fakePrisma(SEED) as unknown as PrismaService);

  it("이름으로 찾으면 그 차의 세대가 모두 나오고, 공개 고질병 수도 붙는다", async () => {
    const result = await service().search("투싼");
    expect(names(result)).toEqual(expect.arrayContaining(["투싼ix", "올 뉴 투싼"]));
    expect(result.every((r) => r.name === "투싼")).toBe(true);
    expect(result[0]).toHaveProperty("_count");
  });

  it("띄어 쓰든 붙여 쓰든, 영어 별칭으로도 찾는다", async () => {
    const s = service();
    expect(names(await s.search("올뉴투싼"))).toContain("올 뉴 투싼");
    expect(names(await s.search("올 뉴 투싼"))).toContain("올 뉴 투싼");
    expect(names(await s.search("TUCSON"))).toEqual(expect.arrayContaining(["투싼ix", "올 뉴 투싼"]));
  });

  it("제조사와 함께 쳐도 찾는다(예전에는 0건)", async () => {
    const result = await service().search("현대 투싼");
    expect(result.length).toBeGreaterThan(0);
    expect(result.every((r) => r.maker === "현대" && r.name === "투싼")).toBe(true);
  });

  it("연식을 주면 그 해에 팔던 세대만", async () => {
    const result = await service().search("투싼", 2016);
    expect(names(result)).toContain("올 뉴 투싼");
    expect(result.every((r) => r.yearFrom <= 2016 && (r.yearTo === null || r.yearTo >= 2016))).toBe(true);
  });

  it("이름이 딱 맞는 차가 별칭에만 걸리는 차보다 위", async () => {
    const result = await service().search("k5");
    expect(result[0].name.toLowerCase()).toBe("k5");
  });

  it("없는 이름은 빈 배열, DB에 두 번째 조회를 하지 않는다", async () => {
    const prisma = fakePrisma(SEED);
    const s = new CarsService(prisma as unknown as PrismaService);
    expect(await s.search("없는차이름")).toEqual([]);
    expect(prisma.carModel.findMany.mock.calls.every(([a]) => a.where.id.in === undefined)).toBe(true);
  });

  /** 예전 DB 검색(이름·세대 이름 contains, 별칭 정확히 일치)이 찾던 것은 지금도 모두 찾는지 */
  it("예전 검색이 찾던 세대는 지금도 모두 찾는다", async () => {
    const normalize = (s: string) => s.toLowerCase().replace(/\s/g, "");
    const oldSearch = (q: string, year?: number) =>
      SEED.filter((r) => {
        const k = q.trim().toLowerCase();
        const hit = r.name.toLowerCase().includes(k) || r.displayName.toLowerCase().includes(k) || r.aliases.includes(normalize(q));
        return hit && (!year || (r.yearFrom <= year && (r.yearTo === null || r.yearTo >= year))).valueOf();
      }).map((r) => r.id);

    const queries = new Set<string>();
    for (const r of SEED) {
      queries.add(r.name).add(r.displayName).add(r.displayName.toUpperCase());
      r.aliases.forEach((a) => queries.add(a));
      const cs = Array.from(r.displayName);
      queries.add(cs.slice(1, 3).join("")); // 가운데 두 글자
    }
    const s = new CarSearch(fakePrisma(SEED) as unknown as PrismaService);
    let compared = 0;
    for (const q of queries) {
      if (!q.trim()) continue;
      for (const year of [undefined, 2012, 2020]) {
        const now = new Set(await s.search(q, year));
        for (const id of oldSearch(q, year)) expect(now.has(id), `"${q}" ${year ?? ""} → ${id}`).toBe(true);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(300);
  });

  it("차종을 등록하면 바로 검색된다", async () => {
    const rows = [...SEED];
    const prisma = fakePrisma(rows);
    const created = { id: 999, maker: "현대", name: "테스트카", displayName: "올 뉴 테스트카", generation: "ZZ1", yearFrom: 2021, yearTo: null, aliases: ["testcar"] };
    const s = new CarsService({
      carModel: {
        ...prisma.carModel,
        create: vi.fn(async () => {
          rows.push(created);
          return { ...created, powertrains: [] };
        }),
      },
    } as unknown as PrismaService);
    await s.search("투싼"); // 색인을 먼저 만들어 둔 상태에서
    await s.create({ maker: "현대", name: "테스트카", displayName: "올 뉴 테스트카", generation: "ZZ1", bodyType: "LIGHT", yearFrom: 2021 } as never);
    expect(names(await s.search("testcar"))).toEqual(["올 뉴 테스트카"]);
  });

  it("색인 만들기가 실패하면 다음 검색에서 다시 만든다", async () => {
    const prisma = fakePrisma(SEED);
    const real = prisma.carModel.findMany.getMockImplementation()!;
    prisma.carModel.findMany.mockImplementationOnce(async () => {
      throw new Error("DB 연결 실패");
    });
    const s = new CarSearch(prisma as unknown as PrismaService);
    await expect(s.search("투싼")).rejects.toThrow("DB 연결 실패");
    prisma.carModel.findMany.mockImplementation(real);
    expect((await s.search("투싼")).length).toBeGreaterThan(0);
  });

  it("동시에 온 첫 검색들은 색인을 한 번만 만든다", async () => {
    const prisma = fakePrisma(SEED);
    const s = new CarSearch(prisma as unknown as PrismaService);
    await Promise.all([s.search("투싼"), s.search("k5"), s.search("g80")]);
    expect(prisma.carModel.findMany).toHaveBeenCalledTimes(1); // 세대가 500개 미만이라 한 번에 다 읽힘
  });
});

/** 예전 DB 검색이 받는 조건(name·displayName contains, aliases has, 연식)을 흉내 내는 가짜 */
function fakeDbSearch(rows: Row[]) {
  type Where = { AND: [{ OR: [{ name: { contains: string } }, unknown, { aliases: { has: string } }] }, ...unknown[]] };
  return vi.fn(async ({ where }: { where: Where }) => {
    const k = where.AND[0].OR[0].name.contains.toLowerCase();
    const alias = where.AND[0].OR[2].aliases.has;
    return rows
      .filter((r) => r.name.toLowerCase().includes(k) || r.displayName.toLowerCase().includes(k) || r.aliases.includes(alias))
      .map((r) => ({ ...r, _count: { issues: 0 } }));
  });
}

describe("검색이 실패할 때 (예전 DB 검색으로 전환)", () => {
  afterEach(() => {
    delete process.env.SEARCH_ENGINE;
  });

  it("메모리 색인을 만들지 못하면 예전 DB 검색으로 답한다", async () => {
    const dbSearch = fakeDbSearch(SEED);
    const findMany = vi.fn(async (args: { where: { id?: unknown } }) => {
      if (args.where.id !== undefined) throw new Error("색인용 조회 실패");
      return dbSearch(args as never);
    });
    const s = new CarsService({ carModel: { findMany } } as unknown as PrismaService);
    const result = await s.search("투싼");
    expect(names(result)).toEqual(expect.arrayContaining(["투싼ix", "올 뉴 투싼"]));
  });

  it("SEARCH_ENGINE=db면 메모리 색인을 만들지 않고 예전 DB 검색만 쓴다", async () => {
    process.env.SEARCH_ENGINE = "db";
    const dbSearch = fakeDbSearch(SEED);
    const findMany = vi.fn(async (args: { where: { id?: unknown } }) => {
      if (args.where.id !== undefined) throw new Error("색인을 만들면 안 됩니다");
      return dbSearch(args as never);
    });
    const s = new CarsService({ carModel: { findMany } } as unknown as PrismaService);
    expect(names(await s.search("투싼"))).toEqual(expect.arrayContaining(["투싼ix", "올 뉴 투싼"]));
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
