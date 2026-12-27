<script lang="ts">
  import {getContext, onDestroy, onMount} from 'svelte';
  import {Crosshair, Loader2, Play, RotateCcw, Sparkles, Square} from '@lucide/svelte';
  import {toast} from 'svelte-sonner';
  import type {MainWindowState} from '$lib/types';
  import type {AwakeningOcrWord} from '$lib/core';
  import {neuzosBridge} from '$lib/core';
  import {Button} from '$lib/components/ui/button';
  import {Input} from '$lib/components/ui/input';
  import {Label} from '$lib/components/ui/label';
  import * as Dialog from '$lib/components/ui/dialog';

  type AwakeningConfig = {
    sessionId: string;
    stat: string;
    minimum: number;
    startX: number;
    startY: number;
  };

  type Match = {
    value: number;
    stat: string;
    slot: number;
  };

  const STORAGE_KEY = 'neuzos.awakening-auto-stop-config';
  // The provided image shows the scrolling stat list, not a completed roll.
  // Automatic rerolls must remain disabled until matching is verified against
  // real completed results; otherwise a desirable result could be overwritten.
  const ROLL_RESULT_RECOGNITION_VERIFIED = false;
  const OCR_SETTLE_MS = 850;
  const statOptions = [
    {id: 'dex', label: 'DEX', anchor: 'dex'},
    {id: 'int', label: 'INT', anchor: 'int'},
    {id: 'sta', label: 'STA', anchor: 'sta'},
    {id: 'speed', label: 'Speed %', anchor: 'speed'},
    {id: 'attack-speed', label: 'Attack Speed %', anchor: 'attack'},
    {id: 'defense', label: 'Defense', anchor: 'defense'},
    {id: 'parry', label: 'Parry %', anchor: 'parry'},
  ];

  const mainWindowState = getContext<MainWindowState>('mainWindowState');

  function loadConfig(): AwakeningConfig {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
      return {
        sessionId: typeof saved.sessionId === 'string' ? saved.sessionId : '',
        stat: statOptions.some((option) => option.id === saved.stat) ? saved.stat : 'parry',
        minimum: Number.isFinite(Number(saved.minimum)) ? Math.max(0, Number(saved.minimum)) : 3,
        startX: Number.isFinite(Number(saved.startX)) ? Math.min(100, Math.max(0, Number(saved.startX))) : 50,
        startY: Number.isFinite(Number(saved.startY)) ? Math.min(100, Math.max(0, Number(saved.startY))) : 90,
      };
    } catch {
      return {sessionId: '', stat: 'parry', minimum: 3, startX: 50, startY: 90};
    }
  }

  let config = $state<AwakeningConfig>(loadConfig());
  let dialogOpen = $state(false);
  let running = $state(false);
  let scanning = $state(false);
  let calibrating = $state(false);
  let status = $state('Choose a session, target stat, and minimum value.');
  let match = $state<Match | null>(null);
  let runId = 0;
  let attemptTimer: ReturnType<typeof setTimeout> | null = null;

  const sessions = $derived(mainWindowState.sessions);
  const selectedStat = $derived(statOptions.find((option) => option.id === config.stat) ?? statOptions[0]);

  $effect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  });

  function clearAttemptTimer() {
    if (attemptTimer !== null) {
      clearTimeout(attemptTimer);
      attemptTimer = null;
    }
  }

  function stopRolling(nextStatus = 'Auto-roll stopped.') {
    runId += 1;
    clearAttemptTimer();
    running = false;
    scanning = false;
    status = nextStatus;
  }

  function getClient(): any | null {
    if (!config.sessionId) return null;
    const layouts = mainWindowState.sessionsLayoutsRef[config.sessionId]?.layouts ?? {};
    return Object.values(layouts).find((client: any) => client?.isStarted?.() && client?.captureScreenshot && client?.clickAt) ?? null;
  }

  function clickStart(): boolean {
    const client = getClient();
    if (!client) return false;
    return client.clickAt(config.startX / 100, config.startY / 100) === true;
  }

  function normalize(text: string): string {
    return text.toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function getTargetWords(words: AwakeningOcrWord[]): AwakeningOcrWord[] {
    const anchor = selectedStat.anchor;
    const candidates = words.filter((word) => normalize(word.text) === anchor && word.confidence >= 40);

    if (config.stat !== 'speed') return candidates;

    // "Speed %" and "Attack Speed %" share a word. Exclude the latter when the
    // user explicitly selected the plain Speed stat.
    return candidates.filter((speedWord) => !words.some((word) =>
      normalize(word.text) === 'attack'
      && Math.abs((word.bbox.y0 + word.bbox.y1) - (speedWord.bbox.y0 + speedWord.bbox.y1)) < 14
      && word.bbox.x1 <= speedWord.bbox.x0
      && speedWord.bbox.x0 - word.bbox.x1 < 100
    ));
  }

  function numberRegion(word: AwakeningOcrWord, width: number, height: number) {
    const center = (word.bbox.x0 + word.bbox.x1) / 2;
    const regionWidth = Math.min(width, Math.max(110, Math.round(width * 0.25)));
    const left = Math.max(0, Math.min(width - regionWidth, Math.round(center - regionWidth / 2)));
    const top = Math.max(0, Math.min(height - 1, Math.round(word.bbox.y1 + 2)));
    const regionHeight = Math.max(1, Math.min(height - top, Math.max(40, Math.round(height * 0.13))));
    return {left, top, width: regionWidth, height: regionHeight};
  }

  function parseValue(words: AwakeningOcrWord[]): number | null {
    const text = words.map((word) => word.text).join('').replace(',', '.');
    const found = text.match(/[+-]?\d+(?:\.\d+)?/);
    if (!found) return null;
    const value = Number(found[0]);
    return Number.isFinite(value) ? value : null;
  }

  async function findMatch(imageDataUrl: string, width: number, height: number): Promise<Match | null | 'unreadable'> {
    const textScan = await neuzosBridge.awakening.scan(imageDataUrl, 'text');
    if (textScan.error) throw new Error(textScan.error);

    const targetWords = getTargetWords(textScan.words).sort((a, b) => a.bbox.x0 - b.bbox.x0);
    if (targetWords.length === 0) return 'unreadable';

    for (const [index, targetWord] of targetWords.entries()) {
      const numberScan = await neuzosBridge.awakening.scan(imageDataUrl, 'number', numberRegion(targetWord, width, height));
      if (numberScan.error) throw new Error(numberScan.error);
      const value = parseValue(numberScan.words);
      if (value === null) continue;
      if (value >= config.minimum) {
        return {value, stat: selectedStat.label, slot: index + 1};
      }
    }

    return null;
  }

  function scheduleAttempt(id: number) {
    clearAttemptTimer();
    attemptTimer = setTimeout(() => {
      void runAttempt(id);
    }, OCR_SETTLE_MS);
  }

  async function runAttempt(id: number) {
    if (!running || id !== runId) return;
    const client = getClient();
    if (!client) {
      stopRolling('The selected session is no longer running.');
      return;
    }

    scanning = true;
    status = 'Reading the current awakening result…';
    try {
      const image = await client.captureScreenshot();
      if (!image || !running || id !== runId) return;

      const found = await findMatch(image.dataUrl, image.width, image.height);
      if (!running || id !== runId) return;

      if (found === 'unreadable') {
        stopRolling(`Could not read ${selectedStat.label}. Keep the awakening window visible, then try again.`);
        toast.warning('Awakening auto-roll paused because the target stat could not be read.');
        return;
      }

      if (found) {
        clearAttemptTimer();
        running = false;
        scanning = false;
        match = found;
        status = `${found.stat} ${found.value}% found in Stat ${found.slot}.`;
        dialogOpen = true;
        return;
      }

      if (!clickStart()) {
        stopRolling('Could not click Start. Calibrate the Start position and try again.');
        return;
      }
      scanning = false;
      status = `No ${selectedStat.label} ${config.minimum}%+ yet. Rolling again…`;
      scheduleAttempt(id);
    } catch (error) {
      console.error('Awakening auto-roll failed:', error);
      stopRolling('OCR failed. The auto-roll was paused safely.');
      toast.error('Awakening auto-roll paused because the result could not be read.');
    }
  }

  function startRolling() {
    if (!ROLL_RESULT_RECOGNITION_VERIFIED) {
      status = 'Auto-roll is unavailable until completed awakening results have been verified.';
      return;
    }
    if (!config.sessionId) {
      toast.error('Choose the session that has the awakening window open.');
      return;
    }
    if (!getClient()) {
      toast.error('Start the selected session before enabling auto-roll.');
      return;
    }

    config.minimum = Math.max(0, Number(config.minimum) || 0);
    match = null;
    runId += 1;
    const id = runId;
    running = true;
    scanning = false;
    status = 'Clicking Start, then waiting for the result…';
    if (!clickStart()) {
      stopRolling('Could not click Start. Calibrate the Start position and try again.');
      return;
    }
    scheduleAttempt(id);
  }

  function continueRolling() {
    match = null;
    startRolling();
  }

  function beginCalibration() {
    if (!config.sessionId) {
      toast.error('Choose the session before calibrating Start.');
      return;
    }
    calibrating = true;
    status = 'Click the in-game Start button once to save its position.';
  }

  function resetCalibration() {
    config.startX = 50;
    config.startY = 90;
    status = 'Start position reset to 50% × 90%.';
  }

  onMount(() => {
    const onSessionClick = (event: Event) => {
      if (!calibrating) return;
      const detail = (event as CustomEvent<{sessionId?: string; x?: number; y?: number; viewportWidth?: number; viewportHeight?: number}>).detail;
      if (detail?.sessionId !== config.sessionId || !detail.viewportWidth || !detail.viewportHeight) return;

      config.startX = Math.round((detail.x! / detail.viewportWidth) * 1000) / 10;
      config.startY = Math.round((detail.y! / detail.viewportHeight) * 1000) / 10;
      calibrating = false;
      status = `Start position saved at ${config.startX}% × ${config.startY}%.`;
      toast.success('Start position saved. You can now start auto-roll.');
    };

    document.addEventListener('neuz:session-click', onSessionClick);
    return () => document.removeEventListener('neuz:session-click', onSessionClick);
  });

  onDestroy(() => stopRolling());
</script>

<Dialog.Root bind:open={dialogOpen}>
  <Dialog.Trigger>
    <Button size="icon-xs" variant="outline" class="cursor-pointer" title="Awakening Auto-Stop">
      <Sparkles class="size-3.5" />
    </Button>
  </Dialog.Trigger>
  <Dialog.Content class="w-[calc(100%-2rem)] sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title>Awakening Auto-Stop</Dialog.Title>
      <Dialog.Description>
        Auto-roll is being prepared. Recognition still needs to be checked against completed awakening results before it can be enabled.
      </Dialog.Description>
    </Dialog.Header>

    <div class="space-y-4 py-2">
      {#if match}
        <div class="rounded-md border border-emerald-500/50 bg-emerald-500/10 p-3 text-sm">
          <p class="font-semibold">Match found: {match.stat} {match.value}% in Stat {match.slot}</p>
          <p class="mt-1 text-muted-foreground">Keep this result, or continue rolling?</p>
          <div class="mt-3 flex justify-end gap-2">
            <Button variant="outline" size="sm" onclick={() => { match = null; status = 'Kept the matching result.'; }}>
              Stop
            </Button>
            <Button size="sm" onclick={continueRolling}>
              Continue
            </Button>
          </div>
        </div>
      {/if}

      <div class="grid gap-2">
        <Label for="awakening-session">Session</Label>
        <select id="awakening-session" bind:value={config.sessionId} class="h-9 rounded-md border border-input bg-background px-3 text-sm">
          <option value="">Choose a session</option>
          {#each sessions as session (session.id)}
            <option value={session.id}>{session.label}</option>
          {/each}
        </select>
      </div>

      <div class="grid grid-cols-[1fr_7rem] gap-3">
        <div class="grid gap-2">
          <Label for="awakening-stat">Target stat</Label>
          <select id="awakening-stat" bind:value={config.stat} class="h-9 rounded-md border border-input bg-background px-3 text-sm">
            {#each statOptions as option (option.id)}
              <option value={option.id}>{option.label}</option>
            {/each}
          </select>
        </div>
        <div class="grid gap-2">
          <Label for="awakening-minimum">At least</Label>
          <Input id="awakening-minimum" type="number" min="0" step="0.1" bind:value={config.minimum} />
        </div>
      </div>

      <div class="rounded-md border border-border bg-muted/30 p-3">
        <div class="flex items-center justify-between gap-3">
          <div>
            <p class="text-sm font-medium">Start position</p>
            <p class="text-xs text-muted-foreground">{config.startX}% × {config.startY}% of the game view</p>
          </div>
          <div class="flex gap-2">
            <Button variant="outline" size="sm" onclick={resetCalibration} disabled={running} title="Reset Start position">
              <RotateCcw class="size-3.5" />
            </Button>
            <Button variant="outline" size="sm" onclick={beginCalibration} disabled={running || calibrating}>
              {#if calibrating}
                <Loader2 class="size-3.5 animate-spin" />
                Click Start…
              {:else}
                <Crosshair class="size-3.5" />
                Calibrate
              {/if}
            </Button>
          </div>
        </div>
      </div>

      <p class="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">{status}</p>
    </div>

    <Dialog.Footer>
      {#if running}
        <Button variant="destructive" onclick={() => stopRolling()}>
          <Square class="size-4" />
          Stop auto-roll
        </Button>
      {:else}
        <Button onclick={startRolling} disabled={calibrating || !ROLL_RESULT_RECOGNITION_VERIFIED}>
          {#if scanning}
            <Loader2 class="size-4 animate-spin" />
          {:else}
            <Play class="size-4" />
          {/if}
          Start auto-roll
        </Button>
      {/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
