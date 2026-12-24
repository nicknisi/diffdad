import { spawnSync } from 'node:child_process';
import type { LocalStateStore } from './adapters.ts';
import { createStyleKit, DAD_COPY, dadFaceInline, nextAccentId, type DadMood, type StyleKit } from './brand.ts';
import {
  buildDashboardSections,
  ensureStarterConfig,
  loadDadConfig,
  type DadConfig,
  type DashboardSection,
} from './config.ts';
import { parsePrRef, type ParsedPrRef, type RepoSlug } from './diff-parser.ts';
import { openUrlInBrowser, searchDashboardPrs, type FetchLike, type SearchSectionResult } from './github-sync.ts';
import { renderDadPixelArt } from './pixel-art.ts';
import { fitStyled, sanitizeKeyInput, sanitizeOneLine, sanitizeTerminalText, wrapPlain } from './sanitize.ts';
import type { TuiIO } from './tui.ts';
import type { AccentId, LocalReviewState, OpenPrSummary } from './types.ts';

export type DashboardChoice =
  | { readonly kind: 'pr'; readonly pr: ParsedPrRef; readonly title?: string }
  | { readonly kind: 'local' }
  | { readonly kind: 'demo' }
  | { readonly kind: 'quit' };

export interface CachedSectionData {
  readonly query: string;
  readonly prs: readonly OpenPrSummary[];
  readonly fetchedAt: number;
  readonly error?: string;
}

/** Mutable memory object preserved across Dashboard -> PR Workbench -> Dashboard transitions. */
export interface DashboardMemory {
  activeSectionId?: string;
  accentId?: AccentId;
  readonly cursorBySectionId: Map<string, number>;
  readonly cacheBySectionId: Map<string, CachedSectionData>;
}

export function createDashboardMemory(initialAccent?: AccentId): DashboardMemory {
  return {
    ...(initialAccent ? { accentId: initialAccent } : {}),
    cursorBySectionId: new Map(),
    cacheBySectionId: new Map(),
  };
}

export interface RunDashboardOptions {
  readonly io: TuiIO;
  readonly token: string | null;
  readonly configPath: string;
  readonly initialConfig: DadConfig;
  readonly configWarning?: string;
  readonly repo?: RepoSlug | null;
  readonly stateStore: LocalStateStore;
  readonly backendLabel: string;
  readonly accentId?: AccentId;
  readonly memory?: DashboardMemory;
  readonly fetch?: FetchLike;
  readonly fetchSection?: (section: DashboardSection) => Promise<SearchSectionResult>;
  readonly openBrowser?: (url: string) => void;
  readonly editConfigFile?: (path: string) => Promise<void> | void;
  /** Optional hook receiving every rendered frame for deterministic automated inspection. */
  readonly onFrame?: (lines: readonly string[]) => void;
}

function formatRelativeAge(iso: string, nowMs: number): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

function defaultEditFileInEditor(
  filePath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const editorRaw = env['VISUAL']?.trim() || env['EDITOR']?.trim() || 'vi';
  const parts = editorRaw.split(/\s+/).filter(Boolean);
  const cmd = parts[0] ?? 'vi';
  const extraArgs = parts.slice(1);
  spawnSync(cmd, [...extraArgs, filePath], { stdio: 'inherit' });
}

function rule(cols: number, s: StyleKit): string {
  return s.border((s.ascii ? '-' : '─').repeat(Math.max(1, cols)));
}

function formatLocalBadge(state: LocalReviewState | undefined, s: StyleKit): string {
  if (!state) return '';
  const parts: string[] = [];
  if (state.reviewedChapterKeys.length > 0) parts.push(`${state.reviewedChapterKeys.length} ch`);
  if (state.stagedDrafts.length > 0) parts.push(`${state.stagedDrafts.length} draft`);
  const triaged = Object.values(state.findingTriage).filter((v) => v !== 'open').length;
  if (triaged > 0) parts.push(`${triaged} triaged`);
  if (parts.length === 0) return '';
  return ` ${s.info(`[${parts.join(' · ')}]`)}`;
}

/**
 * Persistent tabbed PR Dashboard TUI for bare `dad`.
 * Features DadMark pixel-art chrome, built-in + `~/.config/dad/config.json` custom filter tabs,
 * lazy per-tab GitHub Search caching, zero-LLM local state badges, split PR preview, and
 * `$EDITOR` config hot-reload.
 */
export async function runDashboard(options: RunDashboardOptions): Promise<DashboardChoice> {
  const {
    io,
    token,
    configPath,
    repo = null,
    stateStore,
    backendLabel,
    fetch: fetchFn,
    openBrowser = openUrlInBrowser,
    editConfigFile,
    onFrame,
  } = options;

  const memory = options.memory ?? createDashboardMemory(options.accentId ?? options.initialConfig.accent);
  let config: DadConfig = options.initialConfig;
  let configWarning: string | undefined = options.configWarning;
  let sections: DashboardSection[] = buildDashboardSections(config, repo);
  let activeTabIdx = Math.max(
    0,
    sections.findIndex((s) => s.id === memory.activeSectionId),
  );
  if (activeTabIdx < 0 || activeTabIdx >= sections.length) activeTabIdx = 0;

  let accentId: AccentId = memory.accentId ?? options.accentId ?? config.accent ?? 'dadcore';
  let filterText = '';
  let modal: 'none' | 'filter' | 'jumpPr' | 'help' = 'none';
  let jumpInput = '';
  let statusMessage: string | null = null;
  let loadingSectionId: string | null = null;
  let loadTick = 0;
  let rateLimitRemaining: number | undefined;
  const localStates = new Map<string, LocalReviewState>();
  const useAltScreen = io.altScreen ?? io.color;

  const activeSection = (): DashboardSection => sections[activeTabIdx] ?? sections[0]!;

  const sectionPrs = (sec: DashboardSection): readonly OpenPrSummary[] => {
    const cached = memory.cacheBySectionId.get(sec.id);
    if (!cached) return [];
    const q = filterText.trim().toLowerCase();
    if (!q) return cached.prs;
    return cached.prs.filter((p) => {
      const hay = `${p.owner}/${p.repo}#${p.number} ${p.title} ${p.author} ${(p.labels ?? []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
  };

  const getCursor = (secId: string, len: number): number => {
    const raw = memory.cursorBySectionId.get(secId) ?? 0;
    const clamped = len > 0 ? Math.max(0, Math.min(len - 1, raw)) : 0;
    memory.cursorBySectionId.set(secId, clamped);
    return clamped;
  };

  const hydrateLocalBadges = async (prs: readonly OpenPrSummary[]): Promise<void> => {
    await Promise.all(
      prs.map(async (p) => {
        const key = `${p.owner}/${p.repo}#${p.number}`;
        try {
          const st = await stateStore.load(key);
          localStates.set(key, st);
        } catch {
          // Best-effort local peek.
        }
      }),
    );
  };

  return await new Promise<DashboardChoice>((resolve) => {
    let finished = false;
    let unsubKey: (() => void) | undefined;
    let unsubResize: (() => void) | undefined;

    const finish = (choice: DashboardChoice): void => {
      if (finished) return;
      finished = true;
      memory.activeSectionId = activeSection().id;
      memory.accentId = accentId;
      unsubKey?.();
      unsubResize?.();
      if (useAltScreen) io.write('\u001b[?25h\u001b[?1049l');
      resolve(choice);
    };

    const render = (): void => {
      if (finished) return;
      const { cols: rawCols, rows: rawRows } = io.size();
      const cols = Math.max(48, rawCols);
      const rows = Math.max(14, rawRows);
      const nowMs = io.now?.() ?? Date.now();
      const s = createStyleKit({
        color: io.color,
        truecolor: io.truecolor,
        ascii: io.ascii ?? false,
        accentId,
      });

      const sec = activeSection();
      const cached = memory.cacheBySectionId.get(sec.id);
      const isLoading = loadingSectionId === sec.id;
      const hasError = Boolean(cached?.error || configWarning);
      const mood: DadMood = isLoading ? 'reading' : hasError ? 'error' : 'calm';
      const face = dadFaceInline(mood, s.ascii, loadTick);
      const list = sectionPrs(sec);
      const cursor = getCursor(sec.id, list.length);
      const selectedPr = list[cursor];

      // Tab strip with cached counts.
      const tabStrip = sections
        .map((tabSec, idx) => {
          const entry = memory.cacheBySectionId.get(tabSec.id);
          const countTag = entry && !entry.error ? ` (${entry.prs.length})` : '';
          const label = `${idx + 1} ${sanitizeOneLine(tabSec.title)}${countTag}`;
          return idx === activeTabIdx ? s.accentBold(`[${label}]`) : s.dim(` ${label} `);
        })
        .join(' ');

      const repoLabel = repo ? `${repo.owner}/${repo.repo}` : 'GitHub';
      const authLabel = token ? s.ok('connected') : s.warn('offline (no GitHub token)');
      const rateLabel = rateLimitRemaining !== undefined ? `  ·  ${s.dim(`API rem: ${rateLimitRemaining}`)}` : '';
      const shortCfgPath = configPath.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');

      const useHeroHeader = s.color && !s.ascii && cols >= 88 && rows >= 28;
      const useCompactPixelHeader = !useHeroHeader && s.color && !s.ascii && cols >= 80 && rows >= 20;
      const headerLines: string[] = [];

      if (useHeroHeader) {
        const art = renderDadPixelArt({
          mood,
          size: 'hero',
          color: s.color,
          truecolor: s.truecolor,
          ascii: s.ascii,
          accent: s.accent,
          tick: loadTick,
        });
        const rightRows: readonly string[] = [
          `${s.accentBold(`${face} dad`)}  ${s.bold('PR Dashboard')}  ${s.dim(`· ${repoLabel}`)}`,
          `${authLabel}  ·  ${s.dim(`engine: ${backendLabel}`)}${rateLabel}`,
          tabStrip,
          `${s.dim('Filter query:')} ${sanitizeOneLine(sec.query)}`,
          modal === 'filter'
            ? `${s.accentBold('Search:')} ${sanitizeOneLine(filterText)}_  ${s.dim('(Enter done · Esc clear)')}`
            : filterText
              ? `${s.accentFg('Filtered by:')} "${sanitizeOneLine(filterText)}" (${list.length} match${list.length === 1 ? '' : 'es'})  ${s.dim('(/ edit · Esc clear)')}`
              : `${s.dim(`Config: ${shortCfgPath}  (press e to edit custom filters)`)}`,
          '',
          `${s.dim('Enter open PR · l local branch · a jump PR URL · r refresh · o browser · D demo')}`,
          `${s.dim('1-9 / Tab switch filter · / search · e edit config · t accent · ? help · q quit')}`,
          '',
          s.dim(`${DAD_COPY.tagline}  (${s.accent.name})`),
        ];
        for (let i = 0; i < art.length; i++) {
          headerLines.push(fitStyled(` ${art[i]}  ${rightRows[i] ?? ''}`, cols));
        }
        headerLines.push(rule(cols, s));
      } else if (useCompactPixelHeader) {
        const art = renderDadPixelArt({
          mood,
          size: 'header',
          color: s.color,
          truecolor: s.truecolor,
          ascii: s.ascii,
          accent: s.accent,
          tick: loadTick,
        });
        const rightRows: readonly string[] = [
          `${s.accentBold(`${face} dad`)}  ${s.bold('PR Dashboard')}  ${s.dim(`· ${repoLabel}`)}  ${authLabel}`,
          tabStrip,
          `${s.dim('Query:')} ${sanitizeOneLine(sec.query)}`,
          modal === 'filter'
            ? `${s.accentBold('Search:')} ${sanitizeOneLine(filterText)}_`
            : s.dim(`Config: ${shortCfgPath} (e to edit)`),
          s.dim('Enter open · 1-9/Tab filters · / search · l local · a jump · r refresh · D demo'),
          s.dim(`${DAD_COPY.tagline} (${s.accent.name})`),
        ];
        for (let i = 0; i < art.length; i++) {
          headerLines.push(fitStyled(` ${art[i]}  ${rightRows[i] ?? ''}`, cols));
        }
        headerLines.push(rule(cols, s));
      } else {
        headerLines.push(
          fitStyled(`${s.accentBold(`${face} dad`)}  ${s.bold('Dashboard')}  ${authLabel}  ${s.dim(repoLabel)}`, cols),
        );
        headerLines.push(fitStyled(tabStrip, cols));
        if (modal === 'filter') {
          headerLines.push(fitStyled(`${s.accentBold('Search:')} ${sanitizeOneLine(filterText)}_`, cols));
        }
        headerLines.push(rule(cols, s));
      }

      const banners: string[] = [];
      if (configWarning) {
        banners.push(fitStyled(s.warn(`Config notice: ${sanitizeOneLine(configWarning)} (press e to edit)`), cols));
      }
      if (cached?.error) {
        banners.push(fitStyled(s.err(`GitHub fetch error: ${sanitizeOneLine(cached.error)} (press r to retry)`), cols));
      }
      if (statusMessage) {
        banners.push(fitStyled(s.info(sanitizeOneLine(statusMessage)), cols));
      }

      const bodyHeight = Math.max(4, rows - headerLines.length - banners.length - 2);
      const bodyLines: string[] = [];

      if (modal === 'jumpPr') {
        const boxW = Math.max(30, Math.min(cols - 2, 82));
        bodyLines.push(s.accentBold(`┌─ Open PR by URL or Ref ${'─'.repeat(Math.max(1, boxW - 26))}┐`));
        bodyLines.push(fitStyled('  Paste a GitHub PR URL, owner/repo#123, or #123 (uses current git repo):', cols));
        bodyLines.push(fitStyled(`  > ${sanitizeOneLine(jumpInput)}_`, cols));
        bodyLines.push(fitStyled(s.dim('  Enter: Open PR workbench   Esc: Cancel'), cols));
        bodyLines.push(s.border(`└${'─'.repeat(Math.max(1, boxW - 2))}┘`));
      } else if (modal === 'help') {
        const boxW = Math.max(30, Math.min(cols - 2, 82));
        bodyLines.push(s.accentBold(`┌─ dad Dashboard Help ${'─'.repeat(Math.max(1, boxW - 23))}┐`));
        const helpRows = [
          '  1-9 / Tab / ←→  Switch filter tabs (built-in + custom ~/.config/dad/config.json)',
          '  j / k or ↑ / ↓  Move PR selection',
          '  Enter           Open PR in full Overview / Findings / Recap workbench',
          '  /               Fuzzy filter PRs inside the active tab',
          '  a               Jump directly to any PR URL or owner/repo#123',
          '  l               Review current local git branch diff (zero GitHub calls)',
          '  r               Force-refresh the active tab from GitHub',
          '  o               Open highlighted PR in your web browser',
          '  e               Edit ~/.config/dad/config.json in $EDITOR and hot-reload tabs',
          '  t               Cycle warm dad accent palette',
          '  D               Launch interactive offline demo',
          '  q / Ctrl+C      Quit',
        ];
        for (const hr of helpRows) bodyLines.push(fitStyled(hr, cols));
        bodyLines.push(s.border(`└${'─'.repeat(Math.max(1, boxW - 2))}┘`));
      } else {
        const renderListPane = (width: number, height: number): string[] => {
          const out: string[] = [];
          const heading = `${s.bold(sanitizeOneLine(sec.title))}  ${s.dim(
            isLoading ? 'loading...' : `${list.length} PR${list.length === 1 ? '' : 's'}`,
          )}`;
          out.push(fitStyled(heading, width));

          if (!token) {
            out.push('');
            for (const wl of wrapPlain(
              'Not authenticated with GitHub. Run `gh auth login` or set DIFFDAD_GITHUB_TOKEN to populate your dashboard tabs.',
              width - 2,
            )) {
              out.push(fitStyled(`  ${s.warn(wl)}`, width));
            }
            out.push('');
            out.push(fitStyled(`  ${s.bold('l')}  Review current local git branch`, width));
            out.push(fitStyled(`  ${s.bold('D')}  Launch offline interactive demo`, width));
            out.push(fitStyled(`  ${s.bold('e')}  Edit ${shortCfgPath}`, width));
            return out;
          }

          if (isLoading && !cached) {
            out.push(fitStyled(s.dim(`  ${DAD_COPY.loadingFrames[loadTick % DAD_COPY.loadingFrames.length]}`), width));
            return out;
          }

          if (list.length === 0) {
            out.push('');
            out.push(
              fitStyled(
                s.dim(
                  filterText
                    ? `  No PRs match "${sanitizeOneLine(filterText)}". Press Esc to clear filter.`
                    : `  No PRs in "${sanitizeOneLine(sec.title)}". Press r to refresh or e to add custom filters.`,
                ),
                width,
              ),
            );
            return out;
          }

          const rowsPerItem = 2;
          const visibleItems = Math.max(1, Math.floor((height - 1) / rowsPerItem));
          const start = Math.max(0, Math.min(cursor - Math.floor(visibleItems / 2), list.length - visibleItems));

          for (let i = start; i < Math.min(list.length, start + visibleItems); i++) {
            const pr = list[i]!;
            const isSel = i === cursor;
            const ptr = isSel ? (s.ascii ? '>' : '▸') : ' ';
            const ref = `${pr.owner}/${pr.repo}#${pr.number}`;
            const stateTag =
              pr.state === 'merged'
                ? s.info('[merged] ')
                : pr.state === 'closed'
                  ? s.dim('[closed] ')
                  : pr.draft
                    ? s.dim('[draft] ')
                    : '';
            const row1 = `${ptr} ${stateTag}${s.bold(ref)}  ${sanitizeOneLine(pr.title)}`;
            out.push(isSel ? s.selectedRow(fitStyled(row1, width)) : fitStyled(row1, width));

            const age = formatRelativeAge(pr.updatedAt, nowMs);
            const key = `${pr.owner}/${pr.repo}#${pr.number}`;
            const localBadge = formatLocalBadge(localStates.get(key), s);
            const labelsStr =
              pr.labels && pr.labels.length > 0
                ? `  ${s.dim(
                    pr.labels
                      .slice(0, 2)
                      .map((l) => `[${sanitizeOneLine(l)}]`)
                      .join(' '),
                  )}`
                : '';
            const row2 = `    @${sanitizeOneLine(pr.author)}${age ? ` · ${age} ago` : ''}${localBadge}${labelsStr}`;
            out.push(fitStyled(s.dim(row2), width));
          }
          return out;
        };

        const renderPreviewPane = (width: number): string[] => {
          if (!selectedPr) {
            return [
              s.bold('Preview'),
              '',
              s.dim('Select a PR to inspect its summary and local dad review progress.'),
              '',
              s.dim(`Active query: ${sanitizeOneLine(sec.query)}`),
            ];
          }
          const prKey = `${selectedPr.owner}/${selectedPr.repo}#${selectedPr.number}`;
          const local = localStates.get(prKey);
          const out: string[] = [];
          const ref = `${selectedPr.owner}/${selectedPr.repo}#${selectedPr.number}`;
          const stateBadge =
            selectedPr.state === 'merged'
              ? s.info('[MERGED]')
              : selectedPr.state === 'closed'
                ? s.dim('[CLOSED]')
                : selectedPr.draft
                  ? s.warn('[DRAFT]')
                  : s.ok('[OPEN]');

          out.push(`${s.bold(sanitizeOneLine(selectedPr.title))}`);
          out.push(
            `${s.accentBold(ref)}  ${stateBadge}  @${sanitizeOneLine(selectedPr.author)}  ${s.dim(formatRelativeAge(selectedPr.updatedAt, nowMs) ? `updated ${formatRelativeAge(selectedPr.updatedAt, nowMs)} ago` : '')}`,
          );
          if (selectedPr.branch && selectedPr.base) {
            out.push(s.dim(`Branch: ${sanitizeOneLine(selectedPr.branch)} -> ${sanitizeOneLine(selectedPr.base)}`));
          }
          if (selectedPr.labels && selectedPr.labels.length > 0) {
            out.push(s.dim(`Labels: ${selectedPr.labels.map((l) => sanitizeOneLine(l)).join(', ')}`));
          }
          out.push(s.dim(sanitizeOneLine(selectedPr.url)));
          out.push('');

          out.push(s.accentBold('Local dad state (zero LLM calls)'));
          if (
            local &&
            (local.reviewedChapterKeys.length > 0 ||
              local.stagedDrafts.length > 0 ||
              Object.keys(local.findingTriage).length > 0)
          ) {
            const triaged = Object.values(local.findingTriage).filter((v) => v !== 'open').length;
            out.push(
              `  Reviewed chapters: ${local.reviewedChapterKeys.length}  ·  Staged drafts: ${local.stagedDrafts.length}  ·  Triaged findings: ${triaged}`,
            );
          } else {
            out.push(s.dim('  Not opened locally yet. Press Enter to start review.'));
          }
          out.push('');

          out.push(s.accentBold('Description'));
          const bodyClean = sanitizeTerminalText(selectedPr.body ?? '').trim();
          if (bodyClean) {
            const bodyLines = bodyClean.split('\n').slice(0, 12);
            for (const bl of bodyLines) {
              if (!bl.trim()) {
                out.push('');
                continue;
              }
              for (const wl of wrapPlain(bl, Math.max(16, width - 2))) {
                out.push(`  ${wl}`);
              }
            }
          } else {
            out.push(s.dim('  (no PR description)'));
          }
          return out;
        };

        if (cols >= 100) {
          const leftW = Math.min(58, Math.max(42, Math.floor(cols * 0.52)));
          const rightW = Math.max(24, cols - leftW - 3);
          const leftLines = renderListPane(leftW, bodyHeight);
          const rightLines = renderPreviewPane(rightW);
          const sep = s.border(s.ascii ? ' | ' : ' │ ');
          for (let i = 0; i < bodyHeight; i++) {
            bodyLines.push(`${fitStyled(leftLines[i] ?? '', leftW)}${sep}${fitStyled(rightLines[i] ?? '', rightW)}`);
          }
        } else {
          const listCap = Math.max(5, Math.floor(bodyHeight * 0.62));
          const leftLines = renderListPane(cols, listCap);
          for (let i = 0; i < listCap; i++) {
            bodyLines.push(fitStyled(leftLines[i] ?? '', cols));
          }
          bodyLines.push(rule(cols, s));
          const previewLines = renderPreviewPane(cols);
          const previewCap = Math.max(2, bodyHeight - listCap - 1);
          for (let i = 0; i < previewCap; i++) {
            bodyLines.push(fitStyled(previewLines[i] ?? '', cols));
          }
        }
      }

      while (bodyLines.length < bodyHeight) bodyLines.push('');
      const footerHints =
        modal === 'none'
          ? cols >= 100
            ? `1-${Math.min(9, sections.length)}/Tab filters · j/k nav · Enter open · / search · a jump PR · l local · r refresh · o browser · e config · D demo · ? help · q quit`
            : `Tab filters · j/k · Enter · / · l local · r · e cfg · D demo · q`
          : 'Enter confirm · Esc cancel';

      const frame = [
        ...headerLines,
        ...banners,
        ...bodyLines.slice(0, bodyHeight),
        rule(cols, s),
        fitStyled(s.dim(footerHints), cols),
      ];
      onFrame?.(frame);
      const text = frame.join('\n');
      if (useAltScreen) {
        io.write(`\u001b[?2026h\u001b[H\u001b[2J${text}\u001b[?2026l`);
      } else {
        io.write(`${text}\n`);
      }
    };

    const loadSection = async (sec: DashboardSection, force = false): Promise<void> => {
      if (!token) {
        render();
        return;
      }
      const existing = memory.cacheBySectionId.get(sec.id);
      if (!force && existing && existing.query === sec.query && !existing.error) {
        await hydrateLocalBadges(existing.prs);
        render();
        return;
      }
      loadingSectionId = sec.id;
      loadTick += 1;
      render();
      try {
        const result = options.fetchSection
          ? await options.fetchSection(sec)
          : await searchDashboardPrs({
              token,
              section: sec,
              ...(fetchFn ? { fetch: fetchFn } : {}),
            });
        if (result.rateLimitRemaining !== undefined) rateLimitRemaining = result.rateLimitRemaining;
        memory.cacheBySectionId.set(sec.id, {
          query: sec.query,
          prs: result.prs,
          fetchedAt: io.now?.() ?? Date.now(),
        });
        await hydrateLocalBadges(result.prs);
        statusMessage = force ? `Refreshed "${sec.title}" (${result.prs.length} PRs).` : null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        memory.cacheBySectionId.set(sec.id, {
          query: sec.query,
          prs: existing?.prs ?? [],
          fetchedAt: io.now?.() ?? Date.now(),
          error: msg,
        });
      } finally {
        if (loadingSectionId === sec.id) loadingSectionId = null;
        render();
      }
    };

    const switchTab = (nextIdx: number): void => {
      if (sections.length === 0) return;
      const wrapped = ((nextIdx % sections.length) + sections.length) % sections.length;
      activeTabIdx = wrapped;
      filterText = '';
      statusMessage = null;
      void loadSection(activeSection(), false);
    };

    const reloadConfigAfterEdit = async (): Promise<void> => {
      try {
        const created = await ensureStarterConfig(configPath);
        const runEdit = async (): Promise<void> => {
          if (editConfigFile) await editConfigFile(configPath);
          else defaultEditFileInEditor(configPath);
        };
        if (io.suspend) await io.suspend(runEdit);
        else await runEdit();

        const loaded = await loadDadConfig({ path: configPath });
        config = loaded.config;
        configWarning = loaded.warning;
        if (config.accent) accentId = config.accent;
        const prevSecId = activeSection().id;
        sections = buildDashboardSections(config, repo);

        // Invalidate cache entries whose section was removed or had its query edited.
        const activeQueries = new Map(sections.map((sec) => [sec.id, sec.query]));
        for (const [id, entry] of memory.cacheBySectionId) {
          if (activeQueries.get(id) !== entry.query) {
            memory.cacheBySectionId.delete(id);
          }
        }
        const matchIdx = sections.findIndex((sec) => sec.id === prevSecId);
        activeTabIdx = matchIdx >= 0 ? matchIdx : 0;
        statusMessage = created
          ? `Created & loaded ${configPath} (${sections.length} tabs).`
          : `Reloaded ${configPath} (${sections.length} tabs).`;
        void loadSection(activeSection(), false);
      } catch (err) {
        statusMessage = `Could not edit config: ${err instanceof Error ? err.message : String(err)}`;
        render();
      }
    };

    const handleKey = (raw: string): void => {
      if (finished) return;
      if (raw === '\u0003') {
        finish({ kind: 'quit' });
        return;
      }

      if (modal === 'help') {
        if (raw === 'q') finish({ kind: 'quit' });
        else {
          modal = 'none';
          render();
        }
        return;
      }

      if (modal === 'jumpPr') {
        if (raw === '\u001b') {
          modal = 'none';
          jumpInput = '';
          render();
          return;
        }
        if (raw === '\r' || raw === '\n') {
          const parsed = parsePrRef(jumpInput, repo);
          if (!parsed) {
            statusMessage = `Invalid PR reference "${sanitizeOneLine(jumpInput)}". Use owner/repo#123 or a GitHub URL.`;
            modal = 'none';
            jumpInput = '';
            render();
            return;
          }
          finish({ kind: 'pr', pr: parsed });
          return;
        }
        if (raw === '\u007f' || raw === '\b') {
          jumpInput = jumpInput.slice(0, -1);
          render();
          return;
        }
        const clean = sanitizeKeyInput(raw);
        if (clean) {
          jumpInput += clean;
          render();
        }
        return;
      }

      if (modal === 'filter') {
        if (raw === '\r' || raw === '\n') {
          modal = 'none';
          render();
          return;
        }
        if (raw === '\u001b') {
          modal = 'none';
          filterText = '';
          render();
          return;
        }
        if (raw === '\u007f' || raw === '\b') {
          filterText = filterText.slice(0, -1);
          render();
          return;
        }
        const clean = sanitizeKeyInput(raw);
        if (clean) {
          filterText += clean;
          memory.cursorBySectionId.set(activeSection().id, 0);
          render();
        }
        return;
      }

      // Normal dashboard browsing
      if (raw === 'q') {
        finish({ kind: 'quit' });
        return;
      }
      if (raw === '\u001b' && filterText) {
        filterText = '';
        render();
        return;
      }
      if (raw === '?') {
        modal = 'help';
        render();
        return;
      }
      if (raw === '/') {
        modal = 'filter';
        render();
        return;
      }
      if (raw === 'a') {
        modal = 'jumpPr';
        jumpInput = '';
        render();
        return;
      }
      if (raw === 'l') {
        finish({ kind: 'local' });
        return;
      }
      if (raw === 'D') {
        finish({ kind: 'demo' });
        return;
      }
      if (raw === 'e') {
        void reloadConfigAfterEdit();
        return;
      }
      if (raw === 't') {
        accentId = nextAccentId(accentId);
        statusMessage = `Accent palette: ${accentId}`;
        render();
        return;
      }
      if (raw === 'r') {
        void loadSection(activeSection(), true);
        return;
      }
      if (raw === '\t' || raw === '\u001b[C') {
        switchTab(activeTabIdx + 1);
        return;
      }
      if (raw === '\u001b[Z' || raw === '\u001b[D') {
        switchTab(activeTabIdx - 1);
        return;
      }
      if (/^[1-9]$/.test(raw)) {
        const idx = Number(raw) - 1;
        if (idx < sections.length) switchTab(idx);
        return;
      }

      const sec = activeSection();
      const list = sectionPrs(sec);
      const cur = getCursor(sec.id, list.length);

      if (raw === 'j' || raw === '\u001b[B') {
        if (list.length > 0) {
          memory.cursorBySectionId.set(sec.id, Math.min(list.length - 1, cur + 1));
          render();
        }
        return;
      }
      if (raw === 'k' || raw === '\u001b[A') {
        if (list.length > 0) {
          memory.cursorBySectionId.set(sec.id, Math.max(0, cur - 1));
          render();
        }
        return;
      }
      if (raw === 'o') {
        const pr = list[cur];
        if (pr) {
          openBrowser(pr.url);
          statusMessage = `Opened ${pr.owner}/${pr.repo}#${pr.number} in browser.`;
          render();
        }
        return;
      }
      if (raw === '\r' || raw === '\n') {
        const pr = list[cur];
        if (pr) {
          finish({
            kind: 'pr',
            pr: { owner: pr.owner, repo: pr.repo, number: pr.number },
            title: pr.title,
          });
        }
      }
    };

    if (useAltScreen) io.write('\u001b[?1049h\u001b[?25l');
    unsubKey = io.onKey(handleKey);
    unsubResize = io.onResize?.(() => render());
    void loadSection(activeSection(), false);
  });
}
