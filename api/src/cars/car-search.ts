import { Logger } from "@nestjs/common";
import type { PrismaService } from "../prisma/prisma.service";
import { compareIds, SearchDoc, SearchHit, SearchIndex, SearchIndexOptions } from "../search-core";

/** 색인에 넣는 세대 한 줄. 검색할 텍스트와 연식 거르기에 필요한 값만 */
export type CarSearchRow = {
  id: number;
  maker: string;
  name: string;
  displayName: string;
  generation: string;
  aliases: string[];
  yearFrom: number;
  yearTo: number | null;
};
type CarMeta = { yearFrom: number; yearTo: number | null };

/**
 * 가중치: 차 이름 > 세대 이름·별칭 > 제조사·세대 코드.
 * "투싼"으로 찾으면 이름이 투싼인 세대가, 설명처럼 붙은 곳에만 있는 것보다 위로 옵니다.
 * 세대가 100개 남짓이라 한 글자 검색("싼", "k")도 전부 훑어 부분 문자열로 찾습니다.
 */
const OPTIONS: SearchIndexOptions = {
  fields: [
    { name: "name", weight: 3 },
    { name: "displayName", weight: 2 },
    { name: "aliases", weight: 2 },
    { name: "maker", weight: 1 },
    { name: "generation", weight: 1 },
  ],
  singleChar: "substring",
};
const BATCH = 500;
const SELECT = { id: true, maker: true, name: true, displayName: true, generation: true, aliases: true, yearFrom: true, yearTo: true } as const;

export function toSearchDoc(r: CarSearchRow): SearchDoc<CarMeta> {
  return {
    id: r.id,
    fields: { name: r.name, displayName: r.displayName, aliases: r.aliases.join(" "), maker: r.maker, generation: r.generation },
    meta: { yearFrom: r.yearFrom, yearTo: r.yearTo },
  };
}

/** 관련도 높은 순 → 같으면 오래된 세대 먼저(예전 정렬) → id */
const byScoreThenYear = (a: SearchHit<CarMeta>, b: SearchHit<CarMeta>) =>
  b.score - a.score || a.meta.yearFrom - b.meta.yearFrom || compareIds(a.id, b.id);

/**
 * 차종(세대) 메모리 검색. 원본은 DB에 있고, 검색용 색인만 메모리에 둡니다.
 * - 처음 검색할 때(또는 서버가 켜질 때 warmUp) DB에서 나눠 읽어 한 번 만듭니다.
 *   만드는 중에 온 검색은 같은 작업을 기다리고, 실패하면 다음 검색에서 다시 만듭니다.
 * - 차종을 등록하면 refresh(id)로 그 세대만 바꿉니다.
 * - 시드 스크립트처럼 서버를 거치지 않고 DB에 넣은 차종은 서버를 다시 켜야 보입니다.
 */
export class CarSearch {
  private readonly logger = new Logger(CarSearch.name);
  private index: SearchIndex<CarMeta> | null = null;
  private building: Promise<SearchIndex<CarMeta>> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /** 서버가 켜질 때 미리 만들어 둡니다. 실패해도 서버는 뜨고, 첫 검색이 다시 시도합니다. */
  warmUp(): void {
    this.ready().catch((e) => this.logger.warn(`검색 색인 미리 만들기 실패, 첫 검색 때 다시 만듭니다: ${e}`));
  }

  /** 검색어(q)와 연식(year)에 맞는 세대 id, 관련도 순 */
  async search(q: string, year?: number): Promise<number[]> {
    const index = await this.ready();
    const { items } = index.search({
      q,
      k: Math.max(index.size, 1), // 예전처럼 맞는 세대를 전부 돌려줍니다
      // 연식이 주어지면 "그 해가 판매 기간 안에 있는" 세대만. yearTo가 null이면 현재 판매 중.
      filter: year === undefined ? undefined : (m) => m.yearFrom <= year && (m.yearTo === null || m.yearTo >= year),
      sort: byScoreThenYear,
    });
    return items.map((h) => h.id as number);
  }

  /** 등록·수정 뒤 DB 저장이 끝나면 부릅니다. 아직 색인이 없으면 처음 만들 때 읽으므로 할 일이 없습니다. */
  async refresh(id: number): Promise<void> {
    if (!this.index) return;
    const row = await this.prisma.carModel.findUnique({ where: { id }, select: SELECT });
    if (row) this.index.upsert(toSearchDoc(row));
    else this.index.remove(id);
  }

  private ready(): Promise<SearchIndex<CarMeta>> {
    if (this.index) return Promise.resolve(this.index);
    if (!this.building) {
      this.building = this.build().then(
        (index) => {
          this.index = index;
          this.building = null;
          return index;
        },
        (e) => {
          this.building = null; // 다음 검색에서 다시 시도
          throw e;
        },
      );
    }
    return this.building;
  }

  private async build(): Promise<SearchIndex<CarMeta>> {
    const started = Date.now();
    const index = new SearchIndex<CarMeta>(OPTIONS);
    let lastId = 0;
    for (;;) {
      // 한꺼번에 읽지 않고, 마지막 id 다음부터 BATCH개씩 끝까지 읽습니다.
      const rows = await this.prisma.carModel.findMany({ where: { id: { gt: lastId } }, orderBy: { id: "asc" }, take: BATCH, select: SELECT });
      for (const r of rows) index.upsert(toSearchDoc(r));
      if (rows.length < BATCH) break;
      lastId = rows[rows.length - 1].id;
    }
    this.logger.log(`검색 색인 준비: 세대 ${index.size}개, ${Date.now() - started}ms`);
    return index;
  }
}
