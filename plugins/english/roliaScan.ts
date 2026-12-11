import { load as parseHTML } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';
import {
  assertNoChallenge,
  checkResponse,
  createPluginError,
} from '@libs/pluginError';

type CatalogEntry = {
  url?: string;
  title?: string;
  cover?: string;
  description?: string;
  type?: string;
  status?: string;
};

type ChapterEntry = {
  id?: string | number;
  url?: string;
  chapter?: string | number;
  title?: string;
  chapter_type?: string;
};

type ChapterListResponse = {
  success?: boolean;
  chapters?: ChapterEntry[];
  has_more?: boolean;
};

type ChapterContentResponse = {
  success?: boolean;
  chapter_type?: string;
  content?: string;
};

type BookMetadata = {
  '@type'?: string | string[];
  author?: string | { name?: string };
  genre?: string | string[];
  description?: string;
  name?: string;
};

const baseUrl = 'https://roliascan.com';
const catalogUrl = baseUrl + '/wp-json/manga/v1/load';
const chapterPageSize = 500;
const maxChapters = 5000;

class RoliaScanPlugin implements Plugin.PluginBase {
  id = 'roliaScan';
  name = 'RoliaScan';
  icon = 'src/en/roliaScan/icon.png';
  site = baseUrl + '/';
  version = '1.0.0';

  private readonly headers = {
    Referer: this.site,
  };

  private toSiteUrl(rawPath: string): string {
    const value = rawPath.trim();
    if (!value) return '';
    if (/^https:\/\//i.test(value)) return value;
    if (value.startsWith('//')) return 'https:' + value;
    return baseUrl + (value.startsWith('/') ? value : '/' + value);
  }

  private isSiteUrl(url: string, pathPrefix: string): boolean {
    return (
      /^https:\/\/(?:www\.)?roliascan\.com(?::443)?\//i.test(url) &&
      new RegExp(
        '^https://(?:www\\.)?roliascan\\.com(?::443)?/' + pathPrefix,
      ).test(url)
    );
  }

  private async fetchText(url: string): Promise<string> {
    const response = await fetchApi(url, { headers: this.headers });
    checkResponse(response);
    const html = await response.text();
    assertNoChallenge(html, url, response.url);
    if (!html.trim()) {
      throw createPluginError('Invalid response from source.', {
        message: 'RoliaScan returned an empty page.',
        url,
      });
    }
    return html;
  }

  private async fetchJson<T>(
    url: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const response = await fetchApi(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...this.headers,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    checkResponse(response);
    const raw = await response.text();
    assertNoChallenge(raw, url, response.url);
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw createPluginError('Invalid response from source.', {
        message: 'RoliaScan returned invalid JSON.',
        url,
      });
    }
  }

  private async loadCatalog(
    pageNo: number,
    searchTerm: string,
    sort: string,
  ): Promise<Plugin.NovelItem[]> {
    if (pageNo < 1) return [];
    const data = await this.fetchJson<CatalogEntry[]>(catalogUrl, {
      page: pageNo,
      search: searchTerm,
      years: '[]',
      genres: '[]',
      types: '["Novel"]',
      statuses: '[]',
      sort,
      genreMatchMode: 'any',
    });
    if (!Array.isArray(data)) {
      throw createPluginError('Invalid response from source.', {
        message: 'RoliaScan returned an invalid novel catalogue.',
        url: catalogUrl,
      });
    }
    const novels: Plugin.NovelItem[] = [];
    const seen: Record<string, boolean> = {};
    for (const entry of data) {
      if (
        !entry ||
        entry.type?.toLowerCase() !== 'novel' ||
        !entry.title?.trim() ||
        !entry.url
      )
        continue;
      const path = this.toSiteUrl(entry.url);
      if (!this.isSiteUrl(path, 'manga/')) continue;
      if (seen[path]) continue;
      seen[path] = true;
      novels.push({
        name: entry.title.trim(),
        path,
        ...(entry.cover ? { cover: this.toSiteUrl(entry.cover) } : {}),
      });
    }
    return novels;
  }

  async popularNovels(pageNo: number): Promise<Plugin.NovelItem[]> {
    return this.loadCatalog(pageNo, '', 'popular_desc');
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    return this.loadCatalog(pageNo, searchTerm.trim(), 'post_desc');
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const url = this.toSiteUrl(novelPath);
    if (!this.isSiteUrl(url, 'manga/')) {
      throw createPluginError(
        'Novel not found (404), it may have been removed from this source.',
        {
          message: 'Invalid RoliaScan novel URL.',
          url,
        },
      );
    }

    const html = await this.fetchText(url);
    const $ = parseHTML(html);
    const title = $('h1').first().text().trim();
    const metadata = this.getBookMetadata($);
    const author =
      typeof metadata?.author === 'string'
        ? metadata.author
        : metadata?.author?.name;
    const rawGenres = metadata?.genre;
    const genres = Array.isArray(rawGenres)
      ? rawGenres
      : typeof rawGenres === 'string'
        ? [rawGenres]
        : [];
    const summary =
      $('#description-content-tab').text().trim() ||
      metadata?.description?.trim() ||
      '';

    const mangaId = $('body').attr('data-manga-id');
    if (!mangaId || !/^\d+$/.test(mangaId)) {
      throw createPluginError('Invalid response from source.', {
        message: 'RoliaScan did not provide a valid novel ID.',
        url,
      });
    }
    if (!title) {
      throw createPluginError('Invalid response from source.', {
        message: 'RoliaScan did not provide a novel title.',
        url,
      });
    }

    const cover = $('meta[property="og:image"]').attr('content') || '';
    const novel: Plugin.SourceNovel = {
      path: url,
      name: title,
      chapters: await this.getChapters(mangaId),
    };
    if (cover) novel.cover = this.toSiteUrl(cover);
    if (author) novel.author = author.trim();
    if (summary) novel.summary = summary;
    if (genres.length) novel.genres = genres.join(', ');
    const statusText =
      (metadata as BookMetadata & { bookStatus?: string })?.bookStatus || '';
    const pageText = $('body').text();
    const status = (statusText + ' ' + pageText).toLowerCase();
    if (/\bcompleted\b/.test(status)) novel.status = NovelStatus.Completed;
    else if (/\bongoing\b/.test(status)) novel.status = NovelStatus.Ongoing;
    else if (/\bon[ -]?hiatus\b|\bhiatus\b/.test(status))
      novel.status = NovelStatus.OnHiatus;
    else if (/\bcancelled\b|\bcanceled\b/.test(status))
      novel.status = NovelStatus.Cancelled;
    return novel;
  }

  private getBookMetadata(
    $: ReturnType<typeof parseHTML>,
  ): BookMetadata | undefined {
    const scripts = $('script[type="application/ld+json"]').toArray();
    for (const script of scripts) {
      const raw = $(script).html() || $(script).text();
      if (!raw.trim()) continue;
      try {
        const parsed = JSON.parse(raw) as BookMetadata | BookMetadata[];
        const entries = Array.isArray(parsed) ? parsed : [parsed];
        const book = entries.find(entry => {
          const type = entry?.['@type'];
          return Array.isArray(type)
            ? type.some(value => value.toLowerCase() === 'book')
            : typeof type === 'string' && type.toLowerCase() === 'book';
        });
        if (book) return book;
      } catch {
        // Ignore unrelated or malformed structured-data blocks.
      }
    }
    return undefined;
  }

  private async getChapters(mangaId: string): Promise<Plugin.ChapterItem[]> {
    const chapters: Plugin.ChapterItem[] = [];
    let offset = 0;
    let hasMore = true;

    while (hasMore && chapters.length < maxChapters) {
      const timestamp = Math.floor(Date.now() / 1000);
      const token = this.chapterToken(timestamp);
      const url =
        baseUrl +
        '/auth/manga-chapters?manga_id=' +
        mangaId +
        '&offset=' +
        offset +
        '&limit=' +
        chapterPageSize +
        '&order=ASC' +
        '&_t=' +
        token +
        '&_ts=' +
        timestamp;
      const response = await this.fetchJson<ChapterListResponse>(url);
      if (
        !response ||
        response.success !== true ||
        !Array.isArray(response.chapters)
      ) {
        throw createPluginError('Invalid response from source.', {
          message: 'RoliaScan could not load the novel chapter list.',
          url,
        });
      }

      for (const entry of response.chapters) {
        if (
          !entry ||
          entry.chapter_type?.toLowerCase() !== 'text' ||
          !entry.url
        )
          continue;
        const chapterUrl = this.toSiteUrl(entry.url);
        if (!this.isSiteUrl(chapterUrl, 'read/')) continue;
        const chapterNumber = Number(entry.chapter);
        const fallbackNumber = chapters.length + 1;
        const number =
          Number.isFinite(chapterNumber) && chapterNumber > 0
            ? chapterNumber
            : fallbackNumber;
        const chapterTitle = (entry.title || '').trim();
        const label =
          'Chapter ' +
          (entry.chapter || number) +
          (chapterTitle && chapterTitle.toLowerCase() !== 'n/a'
            ? ': ' + chapterTitle
            : '');
        chapters.push({
          name: label,
          path: chapterUrl,
          chapterNumber: number,
        });
        if (chapters.length >= maxChapters) break;
      }

      hasMore = response.has_more === true;
      if (response.chapters.length === 0) break;
      offset += response.chapters.length;
    }

    if (chapters.length === 0) {
      throw createPluginError('No readable content was found.', {
        message: 'RoliaScan returned no readable text chapters for this novel.',
      });
    }
    const unique: Plugin.ChapterItem[] = [];
    const seen: Record<string, boolean> = {};
    for (const chapter of chapters) {
      if (seen[chapter.path]) continue;
      seen[chapter.path] = true;
      unique.push(chapter);
    }
    return unique;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const url = this.toSiteUrl(chapterPath);
    if (!this.isSiteUrl(url, 'read/')) {
      throw createPluginError(
        'Chapter not found (404), it may have been removed from this source.',
        {
          message: 'Invalid RoliaScan chapter URL.',
          url,
        },
      );
    }
    const cleanUrl = url.split(/[?#]/)[0].replace(/\/+$/, '');
    const lastSegment = cleanUrl.split('/').pop() || '';
    const idMatch = lastSegment.match(/-(\d+)(?:[?#].*)?$/);
    if (!idMatch) {
      throw createPluginError('Invalid response from source.', {
        message: 'Could not identify the RoliaScan chapter ID.',
        url,
      });
    }
    const endpoint = baseUrl + '/auth/chapter-content?chapter_id=' + idMatch[1];
    const response = await this.fetchJson<ChapterContentResponse>(endpoint);
    if (
      response?.success !== true ||
      response.chapter_type?.toLowerCase() !== 'text' ||
      typeof response.content !== 'string'
    ) {
      throw createPluginError('No readable content was found.', {
        message: 'RoliaScan did not return readable text for this chapter.',
        url: endpoint,
      });
    }

    const $ = parseHTML(
      '<div id="rolia-chapter-content">' + response.content + '</div>',
    );
    const content = $('#rolia-chapter-content');
    content
      .find('script, style, noscript, iframe, nav, header, footer, aside, form')
      .remove();
    const chapterText = content.html() || '';
    if (
      !content
        .find('p')
        .toArray()
        .some(paragraph => $(paragraph).text().trim())
    ) {
      throw createPluginError('No readable content was found.', {
        message: 'RoliaScan returned an empty novel chapter.',
        url: endpoint,
      });
    }
    return chapterText;
  }

  private chapterToken(timestamp: number): string {
    const date = new Date(timestamp * 1000);
    const pad = (value: number) => (value < 10 ? '0' + value : String(value));
    const hour =
      date.getUTCFullYear() +
      pad(date.getUTCMonth() + 1) +
      pad(date.getUTCDate()) +
      pad(date.getUTCHours());
    return md5(timestamp + 'mng_ch_' + hour).slice(0, 16);
  }

  resolveUrl(path: string): string {
    if (/^https?:\/\//i.test(path)) return path;
    return this.toSiteUrl(path);
  }
}

function md5(value: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) bytes.push(value.charCodeAt(i) & 0xff);
  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 0; i < 8; i++)
    bytes.push(i < 4 ? (bitLength >>> (i * 8)) & 0xff : 0);

  const shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5,
    9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11,
    16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10,
    15, 21,
  ];
  const constants: number[] = [];
  for (let i = 0; i < 64; i++)
    constants.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89 | 0;
  let c0 = 0x98badcfe | 0;
  let d0 = 0x10325476;

  for (let offset = 0; offset < bytes.length; offset += 64) {
    const words: number[] = [];
    for (let i = 0; i < 16; i++) {
      const index = offset + i * 4;
      words[i] =
        bytes[index] |
        (bytes[index + 1] << 8) |
        (bytes[index + 2] << 16) |
        (bytes[index + 3] << 24) |
        0;
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + constants[i] + words[g]) | 0;
      const rotated = (sum << shifts[i]) | (sum >>> (32 - shifts[i]));
      const nextB = (b + rotated) | 0;
      a = d;
      d = c;
      c = b;
      b = nextB;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }

  const words = [a0, b0, c0, d0];
  let result = '';
  for (const word of words) {
    for (let i = 0; i < 4; i++) {
      const hex = ((word >>> (i * 8)) & 0xff).toString(16);
      result += hex.length === 1 ? '0' + hex : hex;
    }
  }
  return result;
}

export default new RoliaScanPlugin();
