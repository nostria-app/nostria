import { Component, inject, signal, computed, effect, ChangeDetectionStrategy, OnInit, OnDestroy, linkedSignal, untracked } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import { PanelActionsService } from '../../../services/panel-actions.service';
import { RightPanelService } from '../../../services/right-panel.service';
import { BRAINSTORM_TRUST_RELAY, LEGACY_BRAINSTORM_RELAYS, TrustProviderService, KNOWN_PROVIDERS, KnownProvider } from '../../../services/trust-provider.service';
import { AccountStateService } from '../../../services/account-state.service';
import { TrustService } from '../../../services/trust.service';
import { BrainstormRequestInstance, BrainstormWotApiService } from '../../../services/brainstorm-wot-api.service';
import { BrainstormCalculationService, brainstormErrorMessage } from './brainstorm-calculation.service';
import type { Event as NostrEvent } from 'nostr-tools';

interface TrustProviderTagViewModel {
  kind: number;
  metric: string;
  pubkey: string;
  relay: string;
}

type CountValuesMap = Record<string, Record<string, number>>;

interface CountValueLevelViewModel {
  level: string;
  count: number;
}

interface CountValueGroupViewModel {
  name: string;
  levels: CountValueLevelViewModel[];
}

@Component({
  selector: 'app-trust-settings',
  imports: [
    MatButtonModule,
    MatIconModule,
    MatMenuModule,
    MatProgressBarModule,
    MatProgressSpinnerModule,
    MatTooltipModule,
  ],
  templateUrl: './trust.component.html',
  styleUrl: './trust.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'panel-with-sticky-header' },
})
export class TrustSettingsComponent implements OnInit, OnDestroy {
  private readonly calculation = inject(BrainstormCalculationService);
  trustProviderService = inject(TrustProviderService);
  private accountState = inject(AccountStateService);
  private panelActions = inject(PanelActionsService);
  private rightPanel = inject(RightPanelService);
  private trustService = inject(TrustService);
  private brainstormApi = inject(BrainstormWotApiService);

  /** Available scoring services */
  knownProviders = KNOWN_PROVIDERS;

  followingListLoaded = computed(() => this.accountState.followingListLoaded());
  followingCount = computed(() => this.accountState.followingList().length);
  canRefreshTrustRanks = computed(() => {
    return this.trustService.isEnabled()
      && this.followingListLoaded()
      && this.followingCount() > 0
      && this.refreshStatus() !== 'refreshing';
  });

  /** Trust rank refresh state */
  readonly refreshStatus = this.calculation.refreshStatus;
  readonly refreshTotal = this.calculation.refreshTotal;
  readonly refreshCompleted = this.calculation.refreshCompleted;
  refreshProgress = computed(() => {
    const total = this.refreshTotal();
    if (total === 0) return 0;
    return Math.round((this.refreshCompleted() / total) * 100);
  });

  /** Brainstorm API setup and calculation state */
  readonly brainstormStatusLoading = this.calculation.loading;
  brainstormActivateLoading = signal(false);
  brainstormRecalculateLoading = signal(false);
  brainstormConfigLoading = signal(false);
  readonly brainstormStatusChecked = this.calculation.checked;
  readonly brainstormStatus = this.calculation.status;
  readonly brainstormCountValueGroups = computed(() => {
    const counts = this.brainstormStatus()?.count_values;
    return counts ? this.parseCountValues(counts) : [];
  });
  private readonly actionError = signal<string | null>(null);
  readonly brainstormError = computed(() => this.actionError() ?? this.calculation.error());
  readonly brainstormMessage = linkedSignal<BrainstormRequestInstance | null, string | null>({
    source: this.brainstormStatus,
    computation: () => null,
  });
  copyPasswordStatus = signal<'idle' | 'done' | 'error'>('idle');
  show10040Event = signal(false);
  event10040 = signal<NostrEvent | null>(null);
  event10040Tags = signal<TrustProviderTagViewModel[]>([]);
  copy10040Status = signal<'idle' | 'done' | 'error'>('idle');
  private statusLoadedFor = '';

  canRetryBrainstormActivation = computed(() => {
    return !this.brainstormActivateLoading()
      && !this.brainstormStatusLoading()
      && !this.brainstormRecalculateLoading()
      && !this.brainstormConfigLoading();
  });

  shouldShowPersonalizedScoring = computed(() => {
    return this.isBrainstormActivated()
      || this.brainstormActivateLoading()
      || this.brainstormStatusLoading()
      || this.brainstormRecalculateLoading()
      || this.brainstormConfigLoading()
      || this.brainstormStatusChecked()
      || !!this.brainstormError()
      || !!this.brainstormMessage();
  });

  /** Check if a known provider is enabled */
  isProviderConfigured(provider: KnownProvider): boolean {
    return this.trustProviderService.isKnownProviderConfigured(provider);
  }

  readonly hasFailedBrainstormCalculation = this.calculation.failed;
  readonly hasCompletedBrainstormCalculation = this.calculation.completed;
  readonly canRecalculate = computed(() => this.isBrainstormActivated() && this.hasCompletedBrainstormCalculation());

  constructor() {
    effect(() => {
      const pubkey = this.accountState.pubkey();
      if (!pubkey || !this.trustProviderService.loaded() || !this.isBrainstormActivated()
        || this.brainstormActivateLoading() || this.statusLoadedFor === pubkey) {
        return;
      }

      this.statusLoadedFor = pubkey;
      untracked(() => void this.checkBrainstormStatus());
    });
  }

  needsBrainstormMigration = computed(() => {
    if (!this.trustProviderService.hasEvent()) {
      return false;
    }

    return this.trustProviderService
      .allProviders()
      .some(provider => LEGACY_BRAINSTORM_RELAYS.has(provider.relayUrl));
  });

  ngOnInit(): void {
    this.calculation.setViewing(true);
    if (!this.rightPanel.hasContent()) {
      this.panelActions.setPageTitle($localize`:@@settings.trust.title:Trust`);
    }
  }

  ngOnDestroy(): void {
    this.calculation.setViewing(false);

    if (!this.rightPanel.hasContent()) {
      this.panelActions.clearPageTitle();
    }
  }

  goBack(): void {
    this.rightPanel.goBack();
  }

  /** Open Brainstorm activation page */
  openBrainstorm(): void {
    window.open('https://brainstorm.world/', '_blank', 'noopener,noreferrer');
  }

  isBrainstormActivated(): boolean {
    const requiredTags = new Set(['30382:rank', '30382:followers']);
    const configuredTags = new Set(
      this.trustProviderService
        .allProviders()
        .filter(provider => provider.relayUrl === BRAINSTORM_TRUST_RELAY)
        .map(provider => provider.kindTag),
    );

    return [...requiredTags].every(tag => configuredTags.has(tag));
  }

  async activateProvider(_provider: KnownProvider): Promise<void> {
    const pubkey = this.accountState.pubkey();
    if (!pubkey) {
      this.actionError.set($localize`:@@settings.trust.brainstorm.noAccount:No active account`);
      return;
    }

    this.statusLoadedFor = pubkey;
    this.brainstormActivateLoading.set(true);
    this.actionError.set(null);
    this.brainstormMessage.set(null);

    try {
      await this.configureBrainstorm(pubkey);

      if (this.accountState.pubkey() !== pubkey) return;
      await this.calculation.start(pubkey, 'activation');
    } catch (error) {
      this.actionError.set(brainstormErrorMessage(error));
    } finally {
      this.brainstormActivateLoading.set(false);
    }
  }

  async retryBrainstormActivation(): Promise<void> {
    const brainstormProvider = this.getBrainstormProvider();
    if (!brainstormProvider) {
      this.actionError.set($localize`:@@settings.trust.brainstorm.providerMissing:Brainstorm provider is not available.`);
      return;
    }

    await this.activateProvider(brainstormProvider);
  }

  async checkBrainstormStatus(): Promise<void> {
    const pubkey = this.accountState.pubkey();
    if (!pubkey) {
      this.actionError.set($localize`:@@settings.trust.brainstorm.noAccount:No active account`);
      return;
    }

    this.actionError.set(null);
    this.brainstormMessage.set(null);
    await this.calculation.check(pubkey);
    if (this.brainstormStatusChecked() && !this.brainstormStatus() && !this.brainstormError()) {
      this.brainstormMessage.set($localize`:@@settings.trust.brainstorm.noRun:No calculation found yet.`);
    }
  }

  async startBrainstormCalculation(): Promise<void> {
    if (!this.canRecalculate()) {
      return;
    }

    const pubkey = this.accountState.pubkey();
    if (!pubkey) {
      this.actionError.set($localize`:@@settings.trust.brainstorm.noAccount:No active account`);
      return;
    }

    this.brainstormRecalculateLoading.set(true);
    this.actionError.set(null);
    this.brainstormMessage.set(null);

    try {
      await this.calculation.start(pubkey, 'recalculation');
      this.brainstormMessage.set($localize`:@@settings.trust.brainstorm.recalculateStarted:Recalculation started.`);
    } catch (error) {
      this.actionError.set(brainstormErrorMessage(error));
    } finally {
      this.brainstormRecalculateLoading.set(false);
    }
  }

  async copyBrainstormPassword(): Promise<void> {
    const password = this.brainstormStatus()?.password;
    if (!password) {
      this.copyPasswordStatus.set('error');
      setTimeout(() => this.copyPasswordStatus.set('idle'), 2000);
      return;
    }

    try {
      await navigator.clipboard.writeText(password);
      this.copyPasswordStatus.set('done');
      setTimeout(() => this.copyPasswordStatus.set('idle'), 2000);
    } catch {
      this.copyPasswordStatus.set('error');
      setTimeout(() => this.copyPasswordStatus.set('idle'), 2000);
    }
  }

  async autoConfigureBrainstorm(): Promise<void> {
    const pubkey = this.accountState.pubkey();
    if (!pubkey) {
      this.actionError.set($localize`:@@settings.trust.brainstorm.noAccount:No active account`);
      return;
    }

    this.brainstormConfigLoading.set(true);
    this.actionError.set(null);
    this.brainstormMessage.set(null);

    try {
      await this.configureBrainstorm(pubkey);

      this.brainstormMessage.set($localize`:@@settings.trust.brainstorm.configFromApi:Brainstorm provider tags configured from API.`);
    } catch (error) {
      this.actionError.set(brainstormErrorMessage(error));
    } finally {
      this.brainstormConfigLoading.set(false);
    }
  }

  private async configureBrainstorm(pubkey: string): Promise<void> {
    await this.brainstormApi.authenticate(pubkey);

    const setup = await this.brainstormApi.getSetup(pubkey);
    if (this.accountState.pubkey() !== pubkey || !setup.publisherPubkey || !setup.configTags.length) {
      throw new Error('Brainstorm setup is not available for this account yet');
    }

    this.trustProviderService.setBrainstormProviders(
      setup.configTags.map(([kindTag, pubkey, relayUrl]) => ({ kindTag, pubkey, relayUrl })),
    );
    const result = await this.trustProviderService.publishProviders();
    if (!result.success) {
      throw new Error(result.error || 'Failed to publish provider config');
    }
  }

  private getBrainstormProvider(): KnownProvider | undefined {
    return KNOWN_PROVIDERS.find(provider => provider.name === 'Brainstorm');
  }

  formatIsoDate(dateValue: string | null): string {
    if (!dateValue) {
      return '-';
    }

    const parsedDate = new Date(dateValue);
    if (Number.isNaN(parsedDate.getTime())) {
      return dateValue;
    }

    return parsedDate.toLocaleString();
  }

  toggleShow10040Event(): void {
    const shouldShow = !this.show10040Event();
    this.show10040Event.set(shouldShow);

    if (!shouldShow) {
      return;
    }

    const event = this.trustProviderService.getCurrentEvent();
    this.event10040.set(event);
    if (!event) {
      this.event10040Tags.set([]);
      return;
    }

    this.event10040Tags.set(
      event.tags
        .filter(tag => tag.length >= 3 && tag[0].includes(':'))
        .map(tag => {
          const [kindText, ...metricParts] = tag[0].split(':');
          const kind = Number.parseInt(kindText, 10);
          const metric = metricParts.join(':');

          return {
            kind: Number.isNaN(kind) ? 0 : kind,
            metric,
            pubkey: tag[1],
            relay: tag[2],
          };
        }),
    );
  }

  async copy10040Json(): Promise<void> {
    const event = this.event10040() || this.trustProviderService.getCurrentEvent();
    if (!event) {
      this.copy10040Status.set('error');
      setTimeout(() => this.copy10040Status.set('idle'), 2000);
      return;
    }

    try {
      await navigator.clipboard.writeText(JSON.stringify(event, null, 2));
      this.copy10040Status.set('done');
      setTimeout(() => this.copy10040Status.set('idle'), 2000);
    } catch {
      this.copy10040Status.set('error');
      setTimeout(() => this.copy10040Status.set('idle'), 2000);
    }
  }

  formatNostrTimestamp(timestampSeconds: number): string {
    const parsedDate = new Date(timestampSeconds * 1000);
    if (Number.isNaN(parsedDate.getTime())) {
      return String(timestampSeconds);
    }

    return parsedDate.toLocaleString();
  }

  formatNullableValue(value: string | number | null | undefined): string {
    if (value === null || value === undefined || value === '') {
      return '-';
    }

    return String(value);
  }

  formatStatusLabel(value: string | null | undefined): string {
    const status = (value || '').trim();
    if (!status) {
      return 'unknown';
    }

    return status;
  }

  formatCalculationStatus(value: string | null | undefined): string {
    const status = (value || '').trim().toLowerCase();
    if (!status) {
      return 'UNKNOWN';
    }

    if (status === 'success') {
      return 'COMPLETE';
    }

    if (status === 'failed' || status === 'failure' || status === 'error') {
      return 'FAILED';
    }

    return status.toUpperCase();
  }

  getStatusPillClass(value: string | null | undefined): string {
    const status = (value || '').toLowerCase();
    if (status === 'success') {
      return 'success';
    }

    if (status === 'failed' || status === 'failure' || status === 'error') {
      return 'error';
    }

    return 'neutral';
  }

  private parseCountValues(raw: string): CountValueGroupViewModel[] {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!this.isCountValuesMap(parsed)) {
        return [];
      }

      return Object.entries(parsed).map(([groupName, levelsMap]) => {
        const levels = Object.entries(levelsMap)
          .map(([level, count]) => ({ level, count }))
          .sort((a, b) => Number.parseFloat(a.level) - Number.parseFloat(b.level));

        return {
          name: groupName.replaceAll('_', ' '),
          levels,
        };
      });
    } catch {
      return [];
    }
  }

  private isCountValuesMap(value: unknown): value is CountValuesMap {
    if (typeof value !== 'object' || value === null) {
      return false;
    }

    for (const group of Object.values(value)) {
      if (typeof group !== 'object' || group === null) {
        return false;
      }

      for (const count of Object.values(group)) {
        if (typeof count !== 'number') {
          return false;
        }
      }
    }

    return true;
  }

  refreshTrustRanks(): Promise<void> {
    return this.calculation.refreshTrustRanks();
  }
}
