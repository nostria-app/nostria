import { computed, effect, inject, Injectable, linkedSignal, signal, untracked } from '@angular/core';
import { AccountStateService } from '../../../services/account-state.service';
import { BrainstormRequestInstance, BrainstormWotApiService } from '../../../services/brainstorm-wot-api.service';
import { TrustProviderService } from '../../../services/trust-provider.service';
import { TrustService } from '../../../services/trust.service';

interface RefreshProgress {
  state: 'idle' | 'refreshing' | 'done';
  completed: number;
  total: number;
}

/** Keep a requested calculation and its rank download alive when Settings closes. */
@Injectable({ providedIn: 'root' })
export class BrainstormCalculationService {
  private readonly account = inject(AccountStateService);
  private readonly api = inject(BrainstormWotApiService);
  private readonly providers = inject(TrustProviderService);
  private readonly trust = inject(TrustService);
  private readonly viewing = signal(false);
  private readonly result = linkedSignal<string, BrainstormRequestInstance | null | undefined>({
    source: this.account.pubkey,
    computation: () => undefined,
  });
  private readonly refreshPending = linkedSignal({
    source: this.account.pubkey,
    computation: () => false,
  });
  private readonly checking = linkedSignal({ source: this.account.pubkey, computation: () => false });
  private readonly checkError = linkedSignal<string, string | null>({
    source: this.account.pubkey,
    computation: () => null,
  });
  private readonly progress = linkedSignal<string, RefreshProgress>({
    source: this.account.pubkey,
    computation: () => ({ state: 'idle', completed: 0, total: 0 }),
  });

  readonly loading = this.checking.asReadonly();
  readonly error = this.checkError.asReadonly();
  readonly status = computed(() => this.result() ?? null);
  readonly checked = computed(() => this.result() !== undefined);
  private readonly statusCode = computed(() => this.result()?.status?.trim().toLowerCase());
  readonly failed = computed(() => ['failed', 'failure', 'error'].includes(this.statusCode() ?? ''));
  readonly completed = computed(() => this.statusCode() === 'success' || this.failed());
  readonly refreshStatus = computed(() => this.progress().state);
  readonly refreshTotal = computed(() => this.progress().total);
  readonly refreshCompleted = computed(() => this.progress().completed);

  constructor() {
    effect(onCleanup => {
      const pubkey = this.account.pubkey();
      if (!pubkey || !this.checked() || this.completed() || !this.providers.hasBrainstormRank()
        || (!this.viewing() && !this.refreshPending())) {
        return;
      }

      // Avoid indefinitely retrying missing results or expired logins in the background.
      let misses = 0;
      const timer = setInterval(async () => {
        if (this.checking()) return;
        await this.check(pubkey);
        misses = this.status() && !this.error() ? 0 : misses + 1;
        if (!this.viewing() && misses >= 20) clearInterval(timer);
      }, 15_000);
      onCleanup(() => clearInterval(timer));
    });

    effect(() => {
      if (!this.refreshPending() || !this.completed()) return;
      if (this.failed()) {
        this.refreshPending.set(false);
        return;
      }

      if (!this.account.followingListLoaded() || !this.providers.loaded()
        || this.refreshStatus() === 'refreshing') return;

      this.refreshPending.set(false);
      if (this.providers.hasBrainstormRank()) {
        untracked(() => void this.refreshTrustRanks());
      }
    });
  }

  setViewing(viewing: boolean): void {
    this.viewing.set(viewing);
  }

  async start(pubkey: string, reason: 'activation' | 'recalculation'): Promise<void> {
    this.checkError.set(null);
    let result: BrainstormRequestInstance | null;
    try {
      result = await this.api.startGraperank(pubkey);
    } catch (error) {
      if (reason !== 'activation' || pubkey !== this.account.pubkey()) throw error;
      result = await this.api.getLatestGraperank(pubkey);
    }

    if (pubkey !== this.account.pubkey()) return;
    this.result.set(result);
    this.refreshPending.set(true);
  }

  async check(pubkey: string): Promise<void> {
    if (this.checking() || pubkey !== this.account.pubkey()) return;
    this.checking.set(true);
    this.checkError.set(null);
    try {
      const latest = await this.api.getLatestGraperank(pubkey);
      if (pubkey !== this.account.pubkey()) return;
      this.result.set(latest);
      if (this.viewing()) await this.api.getSetup(pubkey).catch(() => {});
    } catch (error) {
      if (pubkey !== this.account.pubkey()) return;
      this.checkError.set(brainstormErrorMessage(error));
    } finally {
      if (pubkey === this.account.pubkey()) this.checking.set(false);
    }
  }

  async refreshTrustRanks(): Promise<void> {
    const pubkey = this.account.pubkey();
    const follows = this.account.followingList();
    if (!pubkey || !this.trust.isEnabled() || !follows.length || this.refreshStatus() === 'refreshing') return;

    const shouldAbort = () => pubkey !== this.account.pubkey() || !this.trust.isEnabled();
    this.progress.set({ state: 'refreshing', completed: 0, total: follows.length });
    try {
      await this.trust.preloadTrustRanks(follows, {
        forceRefresh: true,
        shouldAbort,
        onProgress: (completed, total) => {
          if (!shouldAbort()) this.progress.set({ state: 'refreshing', completed, total });
        },
      });
    } catch (error) {
      if (pubkey !== this.account.pubkey()) return;
      this.progress.update(progress => ({ ...progress, state: 'idle' }));
      this.checkError.set(brainstormErrorMessage(error));
      return;
    }

    if (pubkey !== this.account.pubkey()) return;
    const done: RefreshProgress = { ...this.progress(), state: shouldAbort() ? 'idle' : 'done' };
    this.progress.set(done);
    setTimeout(() => {
      if (this.progress() === done) this.progress.set({ ...done, state: 'idle' });
    }, 3000);
  }
}

export function brainstormErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  return $localize`:@@settings.trust.brainstorm.errorGeneric:Something went wrong while talking to Brainstorm.`;
}
