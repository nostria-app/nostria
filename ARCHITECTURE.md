- Composer-level publish decisions remain ephemeral. The per-post toggle in the note editor controls whether the current publish operation should first create the X post, then inject a NIP-48 `proxy` tag pointing at that X URL into the Nostr event before signing and publishing to relays.

- After the Nostr event has been accepted by a relay, the app finalizes the backend mapping between the Nostr event id and the previously created X post id. The NIP-48 proxy tag is therefore the user-visible source of truth embedded in the event itself, while the backend mapping supports account-scoped usage tracking and future X metrics sync.

# Nostria - Software Architecture Document

> **Nostria** - Your Social Network
>
> A beautiful, feature-rich Nostr client that puts control back where it belongs: with you.

## Table of Contents

1. [Overview](#overview)
2. [Technology Stack](#technology-stack)
3. [Application Architecture](#application-architecture)
4. [Nostr Protocol Implementation](#nostr-protocol-implementation)
5. [Backend Services](#backend-services)
6. [UI/UX Architecture](#uiux-architecture)
7. [State Management](#state-management)
8. [Navigation & Layout System](#navigation--layout-system)
9. [Media Player System](#media-player-system)
10. [Authentication & Account Management](#authentication--account-management)
11. [Relay Architecture](#relay-architecture)
12. [Encryption & Privacy](#encryption--privacy)
13. [Performance Optimization](#performance-optimization)
14. [Server-Side Rendering (SSR)](#server-side-rendering-ssr)
15. [Platform Support](#platform-support)
16. [Content Creation](#content-creation)
17. [Command Palette](#command-palette)
18. [AI Features](#ai-features)
19. [Agent Discovery](#agent-discovery)
20. [Key Design Decisions](#key-design-decisions)
21. [Development Guidelines](#development-guidelines)

---

## Overview

Nostria is a decentralized social media client built on the Nostr protocol. It provides a beautiful, responsive user experience across all platforms while maintaining the core principles of decentralization, user sovereignty, and censorship resistance.

### Core Principles

IMPORTANT: Make sure that in the UI for users, you don't call things for "events", but for "posts". For code it's good to call it "event" and "events", but user-facing texts should say "post" and "posts".

- **Decentralization**: No central server dependency; users control their data and relay connections
- **User Sovereignty**: Full control over identity, data, and social graph
- **Performance First**: Optimized rendering, lazy loading, and efficient resource management, including local database caching and retrieval.
- **Universal Access**: Works on web, desktop (Tauri), and mobile (PWA/Bubblewrap)
- **Beautiful Design**: Glass-effect UI with modern Material 3 theming

### Key Features

- **Feeds**: Customizable content feeds with multiple sources (following, public, trending, search)
- **Summary**: Content summarization for quick overview
- **Messages**: Encrypted direct messaging (NIP-04, NIP-17, NIP-44)
- **Articles**: Long-form content support (NIP-23)
- **Discover**: Content discovery and exploration
- **People**: Profile management and social connections
- **Collections**: Follow sets and content organization
- **Music**: Integrated music player with offline support
- **Podcasts**: NIP-F4 episodes and shows, played through the shared media player
- **Streams**: Live streaming viewer
- **Notifications**: Real-time activity notifications
- **Push Notifications**: Some notifications via web push, such as Zaps, Follows and more. This is handled by separate service hosted by Nostria.
- **Native Notifications**: Tauri uses `DesktopNotificationService` and the notification plugin to deliver new messages and social activity locally, without backend device registration. Device-only preferences live in `LocalSettingsService`. Delivery checks permission, account, mutes, focus, freshness and duplicate IDs; previews default off. Desktop social polling continues every minute while minimized. Browser polling retains its visibility-aware five-minute interval. Quitting, sleep and mobile OS suspension stop local delivery; web push remains a separate backend feature.
- **Zaps**: Bitcoin Lightning payments (NIP-57)

---

## Technology Stack

### Frontend

| Technology             | Purpose                                   |
| ---------------------- | ----------------------------------------- |
| **Angular 22+**        | Core framework with standalone components |
| **Angular Material 3** | UI component library                      |
| **TypeScript**         | Type-safe development                     |
| **Signals**            | Reactive state management                 |
| **nostr-tools**        | Nostr protocol implementation             |
| **@getalby/sdk**       | Lightning/NWC wallet integration          |

### Backend Services (Nostria-Provided)

| Service              | URL Pattern                                 | Purpose                              |
| -------------------- | ------------------------------------------- | ------------------------------------ |
| **Image Proxy**      | `proxy.{region}.nostria.app`                | Optimized image delivery and caching |
| **Metadata Service** | `metadata.nostria.app`                      | OpenGraph/social preview fetching    |
| **Discovery Relay**  | `discovery.{region}.nostria.app`            | Relay discovery and bootstrapping    |
| **CORS Proxy**       | `proxy.{region}.nostria.app/api/cors-proxy` | Cross-origin resource fetching       |

### Desktop/Mobile

| Technology     | Purpose                       |
| -------------- | ----------------------------- |
| **Tauri**      | Desktop application packaging |
| **Bubblewrap** | Android TWA packaging         |
| **PWA**        | Progressive Web App support   |

---

## Application Architecture

### Project Structure

```
src/
├── app/
│   ├── api/              # Generated API clients
│   ├── components/       # Reusable UI components
│   ├── directives/       # Angular directives
│   ├── interfaces/       # TypeScript interfaces
│   ├── models/           # Data models
│   ├── pages/            # Route-level page components
│   ├── pipes/            # Angular pipes
│   ├── services/         # Business logic and data services
│   ├── utils/            # Utility functions
│   └── workers/          # Web workers
├── environments/         # Environment configurations
├── locale/               # i18n translation files
└── types/                # TypeScript type definitions
```

### Component Architecture

All components follow these patterns:

- **Standalone Components**: No NgModules; each component is self-contained
- **OnPush Change Detection**: `changeDetection: ChangeDetectionStrategy.OnPush`
- **Signal-Based State**: Using `signal()`, `computed()`, and `effect()`
- **Input/Output Functions**: `input()` and `output()` instead of decorators
- **Native Control Flow**: `@if`, `@for`, `@switch` instead of structural directives

```typescript
@Component({
  selector: 'app-example',
  templateUrl: './example.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ExampleComponent {
  // Inputs using signal-based input()
  data = input.required<DataType>();
  optional = input<string>();

  // Outputs using output()
  selected = output<Item>();

  // Services using inject()
  private readonly service = inject(ExampleService);

  // Local state with signals
  items = signal<Item[]>([]);
  loading = signal(false);

  // Derived state with computed
  filteredItems = computed(() => this.items().filter((item) => item.active));
}
```

### Service Architecture

Services follow single-responsibility principle:

- **`providedIn: 'root'`**: Singleton services for global state
- **`inject()` Function**: Constructor injection via inject function
- **Signal-Based State**: Reactive state with signals
- **Lazy Loading**: On-demand service initialization where appropriate

---

## Nostr Protocol Implementation

### Supported NIPs

Nostria implements the following Nostr Implementation Possibilities (NIPs):

| NIP          | Name                              | Status         |
| ------------ | --------------------------------- | -------------- |
| NIP-01       | Basic protocol flow               | ✅ Implemented |
| NIP-02       | Contact List and Petnames         | ✅ Implemented |
| NIP-04       | Encrypted Direct Message (Legacy) | ✅ Implemented |
| NIP-05       | DNS-based identifiers             | ✅ Implemented |
| NIP-07       | Browser extension signing         | ✅ Implemented |
| NIP-09       | Event Deletion                    | ✅ Implemented |
| NIP-10       | Text Notes and Threads            | ✅ Implemented |
| NIP-11       | Relay Information                 | ✅ Implemented |
| NIP-17       | Private Direct Messages           | ✅ Implemented |
| NIP-18       | Reposts                           | ✅ Implemented |
| NIP-19       | bech32-encoded entities           | ✅ Implemented |
| NIP-21       | `nostr:` URL scheme               | ✅ Implemented |
| NIP-22       | Comments                          | ✅ Implemented |
| NIP-23       | Long-form Content (Articles)      | ✅ Implemented |
| NIP-25       | Reactions                         | ✅ Implemented |
| NIP-27       | Text Note References              | ✅ Implemented |
| NIP-30       | Custom Emoji                      | ✅ Implemented |
| NIP-36       | Sensitive Content                 | ✅ Implemented |
| NIP-42       | Relay Authentication              | ✅ Implemented |
| NIP-44       | Encrypted Payloads (Gift Wrap)    | ✅ Implemented |
| NIP-45       | Event Counts                      | ✅ Implemented |
| NIP-46       | Nostr Remote Signing              | ✅ Implemented |
| NIP-47       | Nostr Wallet Connect              | ✅ Implemented |
| NIP-50       | Keywords filter (Search)          | ✅ Implemented |
| NIP-51       | Lists (Bookmarks, Mutes)          | ✅ Implemented |
| NIP-52       | Calendar Events                   | ✅ Implemented |
| NIP-55       | Android Signer                    | ✅ Implemented |
| NIP-57       | Lightning Zaps                    | ✅ Implemented |
| NIP-58       | Badges                            | ✅ Implemented |
| NIP-65       | Relay List Metadata               | ✅ Implemented |
| NIP-68       | Picture-first feeds               | ✅ Implemented |
| NIP-71       | Video Events                      | ✅ Implemented |
| NIP-75       | Zap Goals                         | ✅ Implemented |
| NIP-85       | Trusted Assertions (Web of Trust) | ✅ Implemented |
| NIP-98       | HTTP Auth                         | ✅ Implemented |
| NIP-A0       | Voice Messages                    | ✅ Implemented |
| BUD-01/02/03 | Blossom file storage              | ✅ Implemented |

### Opinionated Decisions

Nostria makes specific protocol decisions:

1. **NIP-65 Relay Flags**: READ/WRITE flags are ignored; all relays are both read and write.
2. **NIP-96**: Not implemented; Blossom is preferred for file storage
3. **NIP-58 Badges**: Both badge definition and badge claim are published to user's relays for self-contained data

### Timestamp Convention

**IMPORTANT**: Nostr uses Unix timestamps in **seconds**, not milliseconds:

```typescript
// Correct
const timestamp = Math.floor(Date.now() / 1000);

// Incorrect
const timestamp = Date.now(); // This is milliseconds!
```

---

## Backend Services

### Image Proxy Service

Used for all profile images **except** the profile details page (where full resolution is needed).

```typescript
// ImageCacheService usage
const optimizedUrl = imageCacheService.getOptimizedImageUrl(originalUrl);
// Returns: https://proxy.{region}.nostria.app/api/ImageOptimizeProxy?w=96&h=96&url=...
```

**Features:**

- Region-based routing (EU, US, etc.)
- Size optimization (default 96x96 for profiles)
- Caching headers for performance
- Configurable per user settings

### Metadata Service

Fetches OpenGraph metadata for URL previews:

```typescript
// OpenGraphService usage
const metadata = await opengraphService.getOpenGraphData(url);
// Fetches from: https://metadata.nostria.app/og?url=...
```

### CORS Proxy Service

For fetching cross-origin resources:

```typescript
// CorsProxyService usage
const proxyUrl = corsProxyService.getProxyUrl(targetUrl);
const response = await corsProxyService.fetch(url);
```

---

## UI/UX Architecture

### Design System

- **Material 3**: Full Angular Material 3 theming
- **Glass Effect**: Translucent toolbars and menus with blur effects
- **Dark/Light Mode**: System-aware with manual override
- **RTL Support**: Arabic and Persian locale support

### CSS Variables (Material 3)

## TODO: These are out of date, the colors. New color scheme to be added.

```scss
// Primary colors
--mat-sys-primary: #c5c0ff;
--mat-sys-on-primary: #2a2278;
--mat-sys-primary-container: #413b8f;

// Surface colors
--mat-sys-surface: #18111b;
--mat-sys-surface-container: #241d27;
--mat-sys-on-surface: #ecdeed;

// Semantic colors
--mat-sys-error: #ffb4ab;
--mat-success-color: #66bb6a;
--nostria-bitcoin: #ff6b1a;

// Elevation
--mat-sys-level0 through --mat-sys-level5

// Corner radius
--mat-sys-corner-small: 8px;
--mat-sys-corner-medium: 12px;
--mat-sys-corner-large: 16px;
```

### Dark Mode Styling

```scss
// Use :host-context for dark mode styles
:host-context(.dark) .your-class {
  background-color: var(--mat-sys-surface-container);
  color: var(--mat-sys-on-surface);
}
```

### Custom Dialog System

Nostria now prefers a Material-derived dialog shell built on top of `MatDialog` for standard dialogs. The shared shell component is `MaterialCustomDialogComponent`, which keeps Angular Material overlay, focus trapping, escape handling, and stacking behavior while applying Nostria-specific header, content, and action layouts.

```typescript
const dialogRef = dialog.open(MyDialogComponent, {
  panelClass: 'material-custom-dialog-panel',
  width: '680px',
  maxWidth: '92vw',
  data: {
    title: 'Dialog Title',
    icon: 'campaign',
  },
});

const result = await dialogRef.afterClosed().toPromise();
```

**Features:**

- Uses Angular Material's overlay, focus management, and accessibility primitives
- Responsive shell: floating dialog on desktop, edge-to-edge full-screen on smaller screens
- Shared Nostria header and action row styling via `MaterialCustomDialogComponent`
- Supports both simple data-driven dialogs and projected custom content via `[dialog-content]`, `[dialog-actions]`, and `[dialog-header-actions]`
- Keeps the content area as the flexible region on mobile so action buttons stay pinned to the bottom

Use `MaterialCustomDialogComponent` for new standard dialogs. The older `CustomDialogComponent` / `CustomDialogService` pair remains in the codebase only for specialized full-screen flows that need direct `visualViewport` tracking or custom back-stack behavior beyond what the Material-derived shell provides.

For the note editor's iPhone/Safari behavior, see [docs/note-editor-ios-keyboard-behavior.md](docs/note-editor-ios-keyboard-behavior.md). That document defines implementation invariants that should not be simplified or removed without validating long-note focus behavior on a physical iPhone Safari device.

---

## State Management

### Signal-Based Architecture

```typescript
@Injectable({ providedIn: 'root' })
export class StateService {
  // Writable signals for state
  private readonly _items = signal<Item[]>([]);

  // Read-only public access
  readonly items = this._items.asReadonly();

  // Computed derived state
  readonly activeItems = computed(() => this._items().filter((i) => i.active));

  // Effects for side effects
  constructor() {
    effect(() => {
      const items = this.items();
      this.persistToStorage(items);
    });
  }
}
```

### Key State Services

| Service                    | Purpose                       |
| -------------------------- | ----------------------------- |
| `AccountStateService`      | Current user account state    |
| `AccountLocalStateService` | Per-account local preferences |
| `ApplicationStateService`  | Global app state              |
| `ProfileStateService`      | Profile data management       |
| `FeedService`              | Feed configuration and data   |
| `SettingsService`          | User settings                 |
| `LocalSettingsService`     | Device-local settings         |

### External Publishing Integrations

Dual-posting integrations follow a split-responsibility model:

- `SettingsService` stores the user's product preference for whether dual-posting should be enabled by default on new posts. This preference is synchronized through the existing Nostr settings event so it follows the user across devices.
- Backend-managed credentials and connection state are kept out of the Nostr settings event. For X dual-posting, OAuth tokens are stored only in the `nostria-service` database and used server-side when the app explicitly requests a dual-post.
- Composer-level publish decisions remain ephemeral. The per-post toggle in the note editor controls whether the current publish operation should also trigger the backend X post call after the Nostr event has been published successfully.

This separation keeps secrets off relays while still allowing user preferences to sync naturally with the rest of the app settings.

### AccountLocalStateService vs LocalSettingsService

These two services serve different purposes for local storage:

#### AccountLocalStateService

**Purpose**: Per-account UI preferences and caching metadata stored locally.

**When to use**: Settings that should be different for each Nostr account on the same device.

**Storage key**: `nostria-account-states` (stores a map keyed by pubkey)

**Examples**:

- `notificationLastCheck`: Timestamp of last notification check (per-account)
- `messagesLastCheck`: Timestamp of last messages check (per-account)
- `zapHistoryLastTimestamp`: Most recent zap timestamp for incremental fetching
- `activeFeed`: The currently selected feed for that account
- `favorites`: User's favorite items
- `musicYoursSectionCollapsed`: UI collapse state for music section
- `trustedMediaAuthors`: Authors whose media is auto-loaded

```typescript
// Usage
private accountLocalState = inject(AccountLocalStateService);

// Get per-account timestamp
const lastZapTimestamp = this.accountLocalState.getZapHistoryLastTimestamp(pubkey);

// Set per-account timestamp
this.accountLocalState.setZapHistoryLastTimestamp(pubkey, timestamp);
```

#### LocalSettingsService

**Purpose**: Technical/global settings that apply across all accounts on the device.

**When to use**: Device-level preferences that don't change based on which account is logged in.

**Storage key**: `nostria-local-settings`

**Examples**:

- `useProxy`: Whether to use the image proxy (network optimization)
- `proxyRegion`: Which regional proxy server to use
- `mediaServer`: Preferred media upload server
- `aiEnabled`: Whether AI features are enabled on this device
- `virtualKeyboardHeight`: Cached keyboard height for mobile

```typescript
// Usage
private localSettings = inject(LocalSettingsService);

// Get global setting
const useProxy = this.localSettings.settings().useProxy;

// Update global setting
this.localSettings.update({ useProxy: true });
```

#### Decision Guide

| Scenario                                    | Service to Use             |
| ------------------------------------------- | -------------------------- |
| "Remember my last feed selection"           | `AccountLocalStateService` |
| "Remember the proxy region for this device" | `LocalSettingsService`     |
| "Track when I last checked notifications"   | `AccountLocalStateService` |
| "Enable AI features on this device"         | `LocalSettingsService`     |
| "Cache timestamp for incremental fetching"  | `AccountLocalStateService` |
| "Store mobile keyboard height"              | `LocalSettingsService`     |

### Data Flow

```
User Action
    ↓
Component (handles UI event)
    ↓
Service (business logic, signal updates)
    ↓
Effect (side effects: persistence, API calls)
    ↓
Signal Update
    ↓
Computed Signals (derived state)
    ↓
Component Template (re-renders via OnPush)
```

---

### App Store subscriptions

Nostria sends the StoreKit transaction with NIP-98 authentication to
`/api/account/verify-store-purchase`. The service checks the transaction with Apple and
returns both the transaction's `isSandbox` flag and the effective account. An active paid
plan takes precedence, so a verified test purchase can leave the account unchanged.
The client caches the returned account and finishes the transaction after verification.

Sandbox plans use the same entitlements as the selected tier. They refresh at Apple's
expiry and on account load. A real purchase starts its own paid period. The service
separates transactions by environment and excludes sandbox activity from paid accounts,
sales and investor revenue.

## Navigation & Layout System

### Unified Menu System

The app uses a single unified menu that slides out from the left side. The menu button in the toolbar displays the user's profile image (or a generic icon if not authenticated).

**Key elements:**

- **Profile Button** (top-left toolbar): Shows user's profile picture, opens the unified left sidenav
- **Left Sidenav**: Contains user profile section with account switcher, navigation items, and settings
- **Right Toolbar Section**: Contains search, notifications, and right panel actions

The profile section at the top of the sidenav includes:

- User avatar and name
- Premium badge (if subscribed)
- Expandable account list for switching between accounts
- Quick action buttons (profile, credentials, settings, theme toggle)

### Two-Column Layout

The app uses a sophisticated two-column layout system:

```
┌──────────────────────────────────────────────────┐
│                    Toolbar                       │
├──────────────────────┬───────────────────────────┤
│                      │                           │
│    Left Panel        │     Right Panel           │
│    (700px)           │     (700px)               │
│                      │                           │
│    - Feeds           │    - Event details        │
│    - Music list      │    - Article content      │
│    - Activity        │    - Profile details      │
│                      │                           │
└──────────────────────┴───────────────────────────┘
```

**Responsive Behavior:**

- **Desktop (>1440px)**: Full two-column (700px + 700px)
- **Tablet (1024-1440px)**: Narrower columns (600px + 600px)
- **Mobile (<1024px)**: Right panel overlays left panel

### Key Navigation Services

| Service                  | Purpose                                                      |
| ------------------------ | ------------------------------------------------------------ |
| `RightPanelService`      | Manages right panel content stack (component-based)          |
| `PanelNavigationService` | Primary navigation service - manages left/right panel stacks |
| `TwoColumnLayoutService` | Column width, visibility, and route categorization           |
| `LayoutService`          | Screen size detection, dialog management                     |

### Right Panel Navigation

The right panel uses a component-based approach (not routing):

```typescript
// Open detail in right panel
rightPanelService.open(
  {
    component: EventPageComponent,
    inputs: { dialogEventId: eventId },
    title: 'Thread',
  },
  `/e/${eventId}`,
);

// Navigate back
rightPanelService.goBack();

// Close panel
rightPanelService.close();
```

**Benefits:**

- Left panel state is preserved
- Clean URLs for sharing
- Independent navigation history
- No router-outlet conflicts

### Customizable Navigation Menu

The hamburger menu supports:

- Adding/removing items
- Drag-and-drop reordering
- Works on both desktop and mobile
- Persisted per-account

---

## Media Player System

### MediaPlayerService

Integrated media player supporting multiple formats:

```typescript
interface MediaItem {
  artwork: string;
  title: string;
  artist: string;
  source: string;
  type: 'Music' | 'Podcast' | 'YouTube' | 'Video' | 'HLS' | 'LiveKit' | 'External';
  isLiveStream?: boolean;
  lyrics?: string;
}
```

**Features:**

- Shuffle and repeat modes
- Queue management with drag-and-drop
- Podcast progress tracking
- Offline music support
- YouTube integration
- Live stream viewer with full-screen mode
- Wake lock to prevent screen sleep
- Expandable player UI

### Native Media Session Bridge

`MediaPlayerService` stays the playback owner, but OS-level media integration is split by runtime:

- Browsers and PWAs use the standard browser `navigator.mediaSession` API.
- Tauri desktop uses the repo-owned Rust bridge in `src-tauri/src/media_session.rs`, which publishes metadata through `souvlaki` and emits `media_action` events back to Angular.
- Tauri Android and iOS use the repo-owned mobile plugin sources under `src-tauri/media-session/`, exposed through the same `media-session` command namespace that the Angular service calls.

Android has an additional split inside the playback layer itself:

- Network-backed music and podcast playback uses the repo-owned Android native player inside `src-tauri/media-session/android/` so playback can continue after the Tauri WebView is backgrounded.
- Offline and blob-backed audio still uses the browser `HTMLAudioElement` path because Android native playback cannot consume WebView `blob:` URLs produced by the offline cache.
- Queue, repeat, shuffle, podcast progress, and metadata publishing still remain centralized in `MediaPlayerService`, with the native Android player only taking over transport control and timeline reporting when selected.

This design keeps one playback state machine in Angular while avoiding Android WebView limitations and the instability of the previous third-party desktop plugin path.

### Playback Modes

- **Minimized**: Small bar at bottom of screen
- **Expanded**: Larger view with artwork and controls
- **Full-screen**: For video/live streams

---

## Authentication & Account Management

### Multi-Account Support

Users can manage multiple Nostr identities:

```typescript
interface NostrUser {
  pubkey: string;
  privkey?: string; // Plain hex or encrypted
  mnemonic?: string; // BIP39 phrase (encrypted)
  source: 'extension' | 'nsec' | 'preview' | 'remote' | 'external';
  bunker?: BunkerPointer; // For NIP-46 remote signing
  isEncrypted?: boolean; // PIN protection flag
  preferredSigningMethod?: 'local' | 'remote';
}
```

### Authentication Methods

| Method                | NIP    | Description                               |
| --------------------- | ------ | ----------------------------------------- |
| **nsec**              | -      | Direct private key (can be PIN-encrypted) |
| **Browser Extension** | NIP-07 | window.nostr interface                    |
| **Remote Signer**     | NIP-46 | Bunker/NIP-46 protocol                    |
| **Android Signer**    | NIP-55 | Android intent-based signing              |

### PIN Protection

Private keys can be encrypted with a user PIN:

```typescript
// CryptoEncryptionService
const encrypted = await cryptoEncryption.encrypt(privateKey, pin);
const decrypted = await cryptoEncryption.decrypt(encrypted, pin);
```

---

## Relay Architecture

### Service Hierarchy

```
RelayServiceBase (relay.ts)
├── AccountRelayService    - User's personal relays
├── SharedRelayService     - Other users' relay discovery
└── DiscoveryRelayService  - Bootstrap/discovery relays

RelayPoolService           - Shared connection pool
SubscriptionManagerService - Global subscription coordination
RelaysService              - Relay statistics, NIP-11, and NIP-45 COUNT capability
```

### NIP-45 Event Counts

Observed relays in IndexedDB (`observedRelays`) store whether the relay speaks `COUNT`:

- `supportsCount`, `countCheckedAt`, `countCheckSource` (`nip11` or live `probe`)
- NIP-11 `supported_nips` including 45 is the fast path (strfry 1.1+)
- Relays that reject `COUNT` (older strfry, e.g. `wss://relay.primal.net`) are tagged `supportsCount: false` and never sent COUNT

Feed cards fire COUNT in parallel with the existing interaction REQ. COUNT updates reaction / reply / zap / repost badges immediately; the REQ still loads the actual events for emoji breakdowns and the thread pane.

### Exact event lookups

Thread pages, parent notes and embedded references use `ReferencedEventService`. It checks IndexedDB
first, then queries relay hints, account relays and the author's relays concurrently. It returns
the first match and saves it with relay hints in the background. Embedded references can retry
with discovery relays. Thread pages leave broader discovery to the user.

For public reads with one complete NIP-01 event ID, `getRelayEvent` closes the subscription on
the first verified match, end of stored events or timeout. Other filters retain the pool's newest
event selection. Requests that explicitly require relay authentication keep the NIP-42 path.

### AccountRelayService

Manages the authenticated user's relay connections:

```typescript
// Initialization
await accountRelay.setAccount(pubkey);

// Usage
const event = await accountRelay.get(filter);
const subscription = accountRelay.subscribe(filter, onEvent, onEose);
await accountRelay.publish(event);
```

### SharedRelayService

For querying other users' content:

```typescript
// Automatically discovers user's relays
const profile = await sharedRelay.getUserProfile(pubkey);
```

### Subscription Limits

- **Maximum 50** total subscriptions
- **Maximum 10** subscriptions per relay
- Automatic deduplication
- Lifecycle tracking

### Following Feed Retrieval Strategy

The `Following` feed uses a hybrid author-priority strategy to minimize time-to-first-render:

1. **Known active authors first** (sorted by `lastPostedAtSec`)
2. **Unknown authors fallback to reverse follow order** (latest follows at the bottom of kind-3 list are queried first)
3. **Incremental render path** pushes events to UI as soon as each relay batch returns

Author activity is persisted in shared IndexedDB (`followingActivity` store) and updated when events arrive from tracked pubkeys.
Tracked pubkeys are built from:

- Default kind-3 following list
- Pubkeys present in the account's People Lists (kind 30000)

Periodic refresh for `Following` uses a **windowed active-first rotation**:

- A fixed top-active slice is always queried each cycle
- Remaining authors are queried via rotating windows so all follows are eventually checked

---

## Encryption & Privacy

### Encryption Service

Supports both legacy and modern encryption:

| Protocol | NIP       | Use Case               |
| -------- | --------- | ---------------------- |
| NIP-04   | Legacy    | Old DM compatibility   |
| NIP-44   | Modern    | New encrypted messages |
| NIP-17   | Gift Wrap | Private DMs            |

```typescript
// EncryptionService usage
const encrypted = await encryption.encrypt(content, recipientPubkey);
const decrypted = await encryption.decrypt(content, senderPubkey);
```

DM history uses independent, inclusive outer-event timestamp cursors per account, relay, and filter. Thread and conversation loading share the NIP-17 inbox scan because gift wraps hide the sender; all decrypted conversations are retained. Legacy NIP-04 threads query both directions for the selected peer. Scans are serialized and bounded to three rounds per gesture, preserve timestamp ties, and retain cursors for manual retry after empty or failed relay responses. Account/cache resets invalidate pending history work. The message view expands cached history first and restores its scroll position after rendering.

### Encrypted Media Flow

Private direct messages can attach encrypted media files. For image and video attachments, Nostria now performs optional client-side preprocessing before encryption so the encrypted payload itself is smaller.

Flow for encrypted media:

```text
User selects image/video
  ↓
Optional local compression on device
  ↓
Encrypt compressed file for recipient(s)
  ↓
Upload encrypted blob to Blossom as original bytes
  ↓
Send Nostr message with decryption metadata
```

Important details:

- Compression happens before encryption for private media attachments.
- Generic files are encrypted and uploaded without media compression.
- Encrypted uploads always use the original encrypted blob; server-side media optimization does not apply after encryption.

### Bunker Queue Management

For remote signers, operations are queued to prevent overwhelming:

```typescript
// Operations queued with 100ms delay between
pendingBunkerOperations = signal(0);
isBunkerConnecting = signal(false);
```

---

## Performance Optimization

### Virtualization Principles

**Critical Rule**: Don't render all items even if available in memory:

```typescript
// Feed rendering with virtual scrolling
displayedItems = computed(() =>
  this.allItems().slice(0, this.visibleCount())
);

// Load more on scroll
onScroll(event: Event) {
  if (this.isNearBottom(event)) {
    this.visibleCount.update(n => n + 20);
  }
}
```

### CDK Virtual Scrolling

If an component already uses Virtual Scrolling, don't automatically change to a different architecture unless explicitly told to do so.

For lists with fixed-height items, use Angular CDK's `ScrollingModule`:

```typescript
import { ScrollingModule } from '@angular/cdk/scrolling';

@Component({
  imports: [ScrollingModule],
  template: `
    <cdk-virtual-scroll-viewport
      [itemSize]="72"
      [minBufferPx]="400"
      [maxBufferPx]="800"
      class="virtual-viewport">
      @for (item of items(); track item.id) {
        <div class="fixed-height-item">{{ item.name }}</div>
      }
    </cdk-virtual-scroll-viewport>
  `,
  styles: [`
    .virtual-viewport {
      height: 100%;
      /* or a fixed height like 500px */
    }
    .fixed-height-item {
      height: 72px; /* Must match itemSize */
    }
  `]
})
```

**When to use CDK Virtual Scrolling:**

- Lists with **fixed-height items** (notifications, zap history, following lists)
- Data sets with 100+ items
- Items that don't need dynamic resizing

**When NOT to use CDK Virtual Scrolling:**

- **Feeds with variable content** (notes with images, articles, reposts)
- Lists where items need to expand/collapse
- Content with unknown height until rendered

**Configuration Parameters:**
| Parameter | Purpose | Typical Value |
|-----------|---------|---------------|
| `itemSize` | Height of each item in pixels | 48-96 |
| `minBufferPx` | Minimum buffer of content to render | 400 |
| `maxBufferPx` | Maximum buffer of content to render | 800 |

**Fixed-Height Layout Strategies:**

For items with optional content (comments, metadata), use these techniques to maintain fixed height:

1. **Truncation with ellipsis**: Show first line with `...`
2. **Inline layout**: Move optional content to same row
3. **Tooltip for overflow**: Full content on hover
4. **Expandable rows**: Click to expand (use manual virtualization instead)

### Image Optimization

- **Profile images**: Always through image proxy (96x96)
- **Profile details page**: Original source (full resolution)
- **Lazy loading**: Images load as they enter viewport
- **Preloading**: Critical images preloaded in background
- **Inline feed images (Tauri only)**: On desktop/mobile (Tauri), inline feed images are routed
  through a native `thumbimg://` URI scheme handled in Rust (`src-tauri/src/image_thumbnail.rs`).
  It downloads, EXIF-orients, downscales (max width ~1080px), disk-caches, and re-encodes images
  as JPEG so WebKit (webkit2gtk) retains small decoded bitmaps instead of full-resolution
  originals — the dominant driver of native memory usage in long feeds. The web build is
  unaffected and loads original URLs directly (no proxy load for feed thumbnails). Frontend entry
  point: `TauriImageService`. The full-resolution original is still used by the image viewer.

### Feature Route Bundles

Angular's application builder creates an ESM split point for every runtime `import()`. Features with
many `loadComponent` routes can therefore emit many small browser chunks. Cohesive route screens can
share one lazy feature boundary through a `*-route-components.ts` barrel that statically re-exports
the feature's components:

```typescript
loadComponent: () =>
  import('./pages/feature/feature-route-components').then((m) => m.FeatureComponent);
```

- Keep the barrel feature-local and load it only from route loaders, so the homepage remains unaffected.
- Group screens users reasonably navigate between within the same feature; do not create broad
  application-wide route barrels.
- Do not import a route bundle from eager services or application configuration. Import a specific
  action component dynamically instead when an eager service needs it.
- Keep named-outlet routes separate when sharing their barrel promotes feature code into the initial
  `main` chunk.
- Validate changes with `npm run build -- --stats-json`; chunk count must decrease without increasing
  the initial transfer size.

### Route Reuse Strategy

Custom `RouteReuseStrategy` preserves component state:

```typescript
@Injectable()
export class CustomReuseStrategy implements RouteReuseStrategy {
  // Preserves feed scroll position
  // Caches heavy components
  // Clears on major navigation changes
}
```

### Change Detection

- **OnPush everywhere**: Components only update on input changes
- **Signal-based**: Fine-grained reactivity
- **Computed caching**: Derived values cached until dependencies change

---

## Server-Side Rendering (SSR)

### SSR-Enabled Routes

```typescript
// app.routes.server.ts
export const serverRoutes: ServerRoute[] = [
  { path: 'e/**', renderMode: RenderMode.Server }, // Events
  { path: 'p/**', renderMode: RenderMode.Server }, // Profiles
  { path: 'u/**', renderMode: RenderMode.Server }, // Usernames
  { path: 'a/**', renderMode: RenderMode.Server }, // Articles
  { path: 'stream/**', renderMode: RenderMode.Server },
  { path: 'music/**', renderMode: RenderMode.Server },
  { path: '**', renderMode: RenderMode.Client }, // Everything else
];
```

### SSR Safety Rules

**CRITICAL**: Never access browser APIs directly:

```typescript
// ❌ WRONG - Will crash SSR
const width = window.innerWidth;

// ✅ CORRECT - Check platform first
import { isPlatformBrowser, PLATFORM_ID } from '@angular/common';

private platformId = inject(PLATFORM_ID);
private isBrowser = isPlatformBrowser(this.platformId);

if (this.isBrowser) {
  const width = window.innerWidth;
}
```

**Forbidden in SSR context:**

- `window`, `document`, `localStorage`
- `navigator`, `location`
- `caches` API (Cache Storage)
- `setTimeout`/`setInterval` (without platform check)
- Any DOM manipulation

### Social Media Bot Detection

The SSR server (`src/server.ts`) detects social media bots and search engine crawlers to provide optimized responses with proper meta tags:

**Detected Bots:**

- Social: Facebook, Twitter, LinkedIn, Discord, Slack, Telegram, WhatsApp, Pinterest, Tumblr
- Search: Google, Bing, Yahoo, DuckDuckGo, Baidu, Yandex
- Other: Embed services, preview generators

```typescript
// Bot detection in server.ts
const BOT_USER_AGENTS = [
  'facebookexternalhit',
  'Facebot',
  'Twitterbot',
  'LinkedInBot',
  'Discordbot',
  'Slackbot',
  'TelegramBot',
  'WhatsApp',
  'Googlebot',
  'bingbot',
  'DuckDuckBot', // ... and more
];
```

### SSR Response Caching

For bot requests, SSR responses are cached in memory to improve performance:

| Configuration           | Value                       | Purpose                  |
| ----------------------- | --------------------------- | ------------------------ |
| `SSR_CACHE_MAX_AGE_MS`  | 5 minutes                   | Cache TTL                |
| `SSR_CACHE_MAX_ENTRIES` | 1000                        | Maximum cached responses |
| Cache-Control (bot)     | `max-age=300, s-maxage=600` | CDN caching headers      |

**Cache Headers:**

- `X-SSR-Cache: HIT` - Response served from cache
- `X-SSR-Cache: MISS` - Fresh SSR render

### Timeout Configuration

Timeouts ensure fast responses for social media bots:

| Component                     | Timeout   | Purpose                          |
| ----------------------------- | --------- | -------------------------------- |
| `METADATA_REQUEST_TIMEOUT_MS` | 1.8 sec   | Optional external metadata fetch |
| `TOTAL_RESOLVER_TIMEOUT_MS`   | 6 seconds | Total resolver time              |
| `RELAY_FETCH_TIMEOUT_MS`      | 3 seconds | Relay queries (stream resolver)  |

On timeout, default meta tags are returned so bots still get a valid response.

### SSR Social Metadata Strategy

SSR social metadata resolution is **local-first**:

- `DataResolver` and `StreamResolver` fetch event/profile data directly from relays during SSR.
- `DataResolver` uses Node's native WebSocket for each short-lived pool. Exact event IDs resolve on the first verified match via `getRelayEvent`. Profiles and addressable events still use newest-event selection across relays.
- External metadata API calls are not used by SSR resolvers.

This reduces dependency on `metadata.nostria.app` for first bot fetches (Discord/X/etc.) and improves preview reliability when upstream metadata API latency spikes.

### MetaService & Canonical URLs

The `MetaService` handles social sharing metadata with proper canonical URL generation:

```typescript
// MetaService usage for SSR
metaService.updateSocialMetadata({
  title: 'Event Title',
  description: 'Event content...',
  image: 'https://...',
  url: 'https://nostria.app/p/npub1...', // Canonical URL
  twitterCard: 'summary_large_image',
});
```

**Canonical URL Generation (og:url):**

The `og:url` meta tag always uses canonical Nostr-encoded URLs, regardless of how the content was accessed:

| Access URL                        | og:url (Canonical)                                      |
| --------------------------------- | ------------------------------------------------------- |
| `/u/sondreb` (username)           | `https://nostria.app/p/npub1zl3g38...`                  |
| `/p/nprofile1...` (with relays)   | `https://nostria.app/p/npub1...` (npub form)            |
| `/a/naddr1...` (with relay hints) | `https://nostria.app/a/naddr1...` (without hints)       |
| `/a/npub.../slug` (friendly URL)  | `https://nostria.app/a/naddr1...` (naddr form)          |
| `/stream/naddr1...` (with relays) | `https://nostria.app/stream/naddr1...` (without relays) |

**Key Files:**

- `src/server.ts` - Bot detection, caching, fallback HTML, agent discovery wiring
- `src/agent-discovery.ts` - robots/sitemap/well-known content types, Link headers, markdown negotiation, MCP
- `src/app/services/meta.service.ts` - Meta tag updates, canonical URL generation
- `src/app/data-resolver.ts` - Profile/event/article metadata resolution
- `src/app/stream-resolver.ts` - Stream metadata resolution

### Resolvers

SSR uses resolvers to fetch metadata before rendering:

| Resolver           | Route                              | Purpose                          |
| ------------------ | ---------------------------------- | -------------------------------- |
| `DataResolver`     | `/p/**`, `/u/**`, `/e/**`, `/a/**` | Profile, event, article metadata |
| `StreamResolver`   | `/stream/**`                       | Live stream metadata             |
| `ArticleResolver`  | `/a/:id/:slug`                     | Article content                  |
| `UsernameResolver` | `/u/:username`                     | Username to pubkey resolution    |

### Fallback HTML

If SSR fails for a bot request, a fallback HTML page is served with default meta tags:

```html
<meta property="og:title" content="Nostria - Your Social Network" />
<meta property="og:description" content="A decentralized social network..." />
<meta property="og:image" content="https://nostria.app/assets/nostria-social.jpg" />
```

---

## Platform Support

### Web (Primary)

- **URL**: https://nostria.app
- **PWA**: Installable with offline support
- **Service Worker**: Caching and background sync

### Desktop (Tauri)

```bash
npm run tauri:dev            # Development
npm run tauri:build          # Cross-platform desktop build
npm run tauri:build:linux    # Linux installers (.AppImage, .deb)
npm run tauri:build:windows  # Windows installers (.msi, .exe)
npm run tauri:build:macos    # Universal macOS DMG
```

**Features:**

- Native window management
- Local bundled Angular frontend from `dist/app/browser`
- Packaged desktop and Android Tauri builds load bundled `index.html`, JS, and CSS from the local app package, not from `https://nostria.app`
- Angular service worker is disabled inside Tauri so packaged builds do not keep serving stale cached shells after an app update
- GitHub Actions workflows for desktop build validation and release publishing

### Mobile

**Android TWA (Bubblewrap):**

```bash
bubblewrap init --manifest https://nostria.app/manifest.webmanifest
bubblewrap build
```

**Android Tauri:**

```bash
npm run tauri android init
npm run tauri:android:dev
npm run tauri:android:run:packaged
```

True Android release installs require a configured signing keystore. For local release-mode testing, use `npm run tauri:android:run:release:local`.

When running inside the Android Tauri app, local signer accounts use native NIP-55 integration through a Tauri Android plugin. The app stores the signer package returned by `get_public_key`, prefers content-resolver requests for background-approved operations, and falls back to Android intents when the signer needs explicit user approval. Web and PWA builds keep the existing `nostrsigner:` URL flow.

---

## Content Creation

Notes use the rich contenteditable composer with inline attachments and reference previews.
The legacy textarea and its device preference have been removed. Scheduling is toggled from
the footer button immediately before advanced options; its date/time panel appears below the editor.

### Device-local scheduled posts

The note composer signs scheduled notes (and media-story companion events) immediately with
the scheduled Unix timestamp in `created_at`. `ScheduledPostsService` persists the signed
payloads and the author's resolved relay destinations atomically in a separate IndexedDB
database, `nostria-scheduled-posts`, outside the event cache and its cleanup/republish paths.
No private keys or unsigned drafts are stored in this queue. Scheduling does not publish.

After the first browser render, the queue checks overdue posts, arms a timer, and checks
again on visibility/online events. Delivery works across account switches without re-signing.
IndexedDB leases coordinate tabs and recover interrupted delivery; retries reuse signed IDs
(at-least-once delivery) with backoff. Each media event is checkpointed after relay acceptance.
Paused and expired posts stay visible without being sent. Before the first delivery attempt,
the author can edit or reschedule a post. Editing uses an isolated composer with autosave
disabled. The original schedule stays in effect until all replacement events are signed,
including the companion note with its updated media reference. The queue checks the original
event IDs and pause state again and replaces the record in one transaction. It keeps the
saved relays for each event kind unless the recipients change.
Completed posts leave the queue after at least one relay accepts each event. Canceling removes
pending work. Clearing device app data removes the queue. The Create menu and command palette
open the calendar inside the note editor. Calendar dates use the device's local time zone.
Edits to already published notes, proof-of-work posts, and X cross-posting cannot be scheduled.

### Editors

| Type            | Component                      | Event Kind                   |
| --------------- | ------------------------------ | ---------------------------- |
| **Note**        | `NoteEditorDialogComponent`    | 1                            |
| **Article**     | `ArticleEditorDialogComponent` | 30023                        |
| **Media**       | `MediaCreatorDialogComponent`  | Varies                       |
| **Video Clip**  | `VideoRecordDialogComponent`   | 1063                         |
| **Audio Clip**  | `AudioRecordDialogComponent`   | 1222 (root), 1244 (replies)  |
| **Live Stream** | `StreamingAppsDialogComponent` | 30311 (NIP-53 live activity) |

### Publishing Flow

```
Content Creation
    ↓
NoteEditorDialog / ArticleEditor
    ↓
Event Construction (nostr-tools)
    ↓
Signing (local, extension, or remote)
    ↓
PublishService
    ↓
AccountRelayService.publish()
    ↓
Multiple relays (user's relay list)
```

### iPhone Safari Note Editor

The note editor has special keyboard-handling behavior on iPhone Safari because the browser pans the visual viewport to reveal lower carets inside focused textareas. That behavior is intentionally handled across both the dialog shell and the editor internals:

- The note editor still uses the legacy `CustomDialogComponent` shell because it follows `visualViewport` offset changes on iOS so the full-screen dialog stays aligned with the visible viewport instead of the layout viewport.
- `NoteEditorDialogComponent` treats the textarea as the only scrollable area in compact keyboard mode; outer dialog wrappers must not become scroll targets while the keyboard is open.
- Compact sizing for the textarea and footer is based on visible viewport geometry and measured footer overlap, not on caret depth or viewport pan amount.
- Focusing deeper in a long note must not move the entire dialog upward; only the textarea scroll position may change to reveal the caret.

These rules are documented in [docs/note-editor-ios-keyboard-behavior.md](docs/note-editor-ios-keyboard-behavior.md) and should be preserved when refactoring the dialog or composer layout.

### Media Upload

Uses Blossom protocol (BUD-01/02/03):

```typescript
// Upload to user's media servers
const uploadResult = await mediaService.uploadFile(file);
// Returns Blossom URL for inclusion in event
```

Nostria now supports three upload strategies for user-selected images and videos:

- `Upload Original`: send the selected file without preprocessing.
- `Local Compression`: preprocess media on the client before upload.
- `Server Compression`: upload the source file and let the Blossom media endpoint optimize it.

The shared `MediaProcessingService` performs client-side preprocessing before the existing `MediaService.uploadFile(...)` call:

- Images are compressed in the browser using canvas-based re-encoding.
- Videos are transcoded/compressed in the browser using Mediabunny.
- If local compression is unsupported or does not reduce file size, the app falls back to uploading the original file.

This keeps the Blossom upload contract stable while allowing upload surfaces such as the note editor, media library, recorded video clips, and encrypted direct messages to reduce file size locally before the upload step.

### Live Stream Publishing

Nostria can publish NIP-53 live activity events directly from the app through `StreamingAppsDialogComponent`. The dialog creates a kind `30311` event with a `d` identifier, host `p` tag, `status`, timestamps, and optional `streaming`, `image`, `alt`, `service`, and `t` tags so the stream is discoverable across Nostr clients.

The app intentionally separates **Nostr live stream publishing** from **video ingest**. Browser-only Nostria still publishes the live activity metadata and can link to inline playback URLs (for example HLS/LiveKit playback URLs), but it now also supports a premium-only browser WHIP workflow for OpenResist. That workflow uses direct camera and microphone capture in the dialog, starts a private provider broadcast first, and lets the user verify the feed before announcing the live event publicly.

When no inline playback URL is available, Nostria can publish the live event with the provider watch page only. Viewers can still discover the stream through Nostr and follow the provider link even without an embedded HLS source.

---

## Command Palette

### Overview

The Command Palette provides quick keyboard-driven access to all app features. It's opened with `Ctrl+K` (or `Cmd+K` on Mac) and supports both keyboard navigation and voice commands.

**Location**: `src/app/components/command-palette-dialog/`

### Features

- **Fuzzy Search**: Commands filtered by label and keywords
- **Keyboard Navigation**: Arrow keys, Enter to execute, Escape to close
- **Voice Commands**: Transcription via local AI (requires AI enabled)
- **Categorized Commands**: Navigation, actions, settings

### Command Structure

```typescript
interface Command {
  id: string; // Unique identifier (e.g., 'nav-music')
  label: string; // Display label (e.g., 'Open Music')
  icon: string; // Material icon name
  action: () => void; // Action to execute
  keywords?: string[]; // Search keywords for fuzzy matching
  description?: string; // Optional description
}
```

### Adding New Commands

**IMPORTANT**: When adding new features or routes to the app, always add corresponding commands to the Command Palette.

```typescript
// In command-palette-dialog.component.ts
commands: Command[] = [
  // ... existing commands
  {
    id: 'nav-newfeature',
    label: 'Open New Feature',
    icon: 'feature_icon',
    action: () => this.router.navigate(['/newfeature']),
    keywords: ['new feature', 'related', 'search', 'terms']
  },
];
```

### Command Categories

| Category                 | ID Prefix | Purpose                               |
| ------------------------ | --------- | ------------------------------------- |
| Navigation - Core        | `nav-`    | Home, Feeds, Messages, Notifications  |
| Navigation - Content     | `nav-`    | Articles, Music, Streams, Media       |
| Navigation - Collections | `nav-`    | Collections, Bookmarks, People, Lists |
| Navigation - Tools       | `nav-`    | Memos, Calendar, Polls, Analytics     |
| Navigation - Account     | `nav-`    | Profile, Settings, Accounts, Backup   |
| Actions                  | `act-`    | Create Note, Create Article, etc.     |

### Voice Commands

When AI transcription is enabled, users can speak commands:

- **Direct navigation**: "Open Music", "Go to Settings"
- **Search**: "Search <term>", "Find <term>"
- **Actions**: "Create Note", "Create Article"

---

## AI Features

### Overview

Nostria includes privacy-focused AI features powered by **Transformers.js**, which runs machine learning models entirely in the browser. No data is sent to external servers, ensuring complete privacy for users.

**Location**: `src/app/services/ai.service.ts` and `src/app/workers/ai.worker.ts`

### Architecture

```
User Request
    ↓
AiService (main thread)
    ↓
Web Worker (ai.worker.ts)
    ↓
Transformers.js (ONNX Runtime)
    ↓
Local ML Models (cached in browser)
```

### Supported Tasks

| Task                   | Model               | Use Case                            |
| ---------------------- | ------------------- | ----------------------------------- |
| **Summarization**      | distilbart-cnn-6-6  | Summarize long articles/threads     |
| **Translation**        | opus-mt-\*          | Translate content between languages |
| **Transcription**      | whisper-tiny        | Voice-to-text for command palette   |
| **Text-to-Speech**     | speecht5_tts        | Read content aloud                  |
| **Sentiment Analysis** | distilbert-sst-2    | Analyze content sentiment           |
| **Text Generation**    | LaMini-Flan-T5-783M | Generate text responses             |

### Privacy Model

**Key Principle**: All AI processing happens locally in the user's browser.

- Models are downloaded once and cached in IndexedDB
- No API calls to external AI services
- User content never leaves the device
- Full functionality works offline (after initial model download)

### Service Usage

```typescript
// AiService injection
private ai = inject(AiService);

// Check if AI is enabled in settings
if (this.settings.settings().aiEnabled) {
  // Summarize text
  const summary = await this.ai.summarizeText(longText);

  // Translate content
  const translated = await this.ai.translateText(
    text,
    'Xenova/opus-mt-es-en'  // Spanish to English
  );

  // Transcribe audio
  const transcript = await this.ai.transcribeAudio(audioData);
}
```

### Model Management

Models are managed through the AI Settings page (`/ai/settings`):

```typescript
// Load a model (downloads if not cached)
await ai.loadModel('summarization', ai.summarizationModelId, (progress) => {
  console.log('Download progress:', progress);
});

// Check if model is loaded/cached
const status = await ai.checkModel('summarization', modelId);
// { loaded: boolean, cached: boolean }

// Delete model from cache
await ai.deleteModelFromCache(modelId);

// Clear all cached models
await ai.clearAllCache();
```

### Settings Integration

AI features are controlled via user settings:

| Setting                  | Purpose                           |
| ------------------------ | --------------------------------- |
| `aiEnabled`              | Master toggle for all AI features |
| `aiSummarizationEnabled` | Enable content summarization      |
| `aiTranslationEnabled`   | Enable translation                |
| `aiTranscriptionEnabled` | Enable voice transcription        |
| `aiSpeechEnabled`        | Enable text-to-speech             |
| `aiSentimentEnabled`     | Enable sentiment analysis         |

### Web Worker Implementation

AI processing runs in a Web Worker to prevent UI blocking:

```typescript
// ai.worker.ts handles:
// - Model loading and caching
// - Inference execution
// - Progress reporting back to main thread

// Main thread receives:
// - 'progress' events during model download
// - 'error' events on failure
// - Result payload on success
```

### Available Translation Models

The app includes 50+ translation model pairs supporting languages including:

- European: English, Spanish, French, German, Italian, Portuguese, etc.
- Asian: Chinese, Japanese, Korean, Vietnamese, Thai, Hindi, etc.
- Other: Arabic, Russian, Ukrainian, Turkish, etc.

---

## Agent Discovery

Nostria publishes machine-readable discovery documents so AI agents can find public APIs, crawl rules, and Nostr HTTP auth (NIP-98) without scraping HTML.

| Path | Role |
| --- | --- |
| `/robots.txt` | RFC 9309 crawl rules, AI bot `User-agent` blocks, Content-Signal, sitemap + Agentmap |
| `/sitemap.xml` | Canonical public app URLs |
| `/auth.md` | Agent registration / NIP-98 instructions |
| `/.well-known/api-catalog` | RFC 9727 linkset (`application/linkset+json`) |
| `/.well-known/oauth-protected-resource` | RFC 9728 resource metadata (issuer is Nostria; HTTP auth is NIP-98) |
| `/.well-known/oauth-authorization-server` | RFC 8414 + `agent_auth` pointing at `/auth.md` |
| `/.well-known/mcp/server-card.json` | MCP Server Card; transport `POST /mcp` |
| `/.well-known/agent-skills/index.json` | Agent Skills Discovery RFC v0.2.0 |
| `/.well-known/ai-catalog.json` | ARD / ai-catalog manifest |

The homepage returns RFC 8288 `Link` headers (`api-catalog`, `service-doc`, `service-desc`, `ai-catalog`). Requests with `Accept: text/markdown` receive markdown (`Content-Type: text/markdown`, `x-markdown-tokens`) instead of HTML. WebMCP tools register from `/webmcp.js` on page load.

OAuth token/authorize endpoints exist only as discovery-compatible stubs that return `nip98_required`. They do not mint bearer tokens.

### DNS-AID (operator action)

HTTP cannot publish DNS-AID. At the DNS host for `nostria.app`, add DNSSEC-signed ServiceMode records, for example:

```
_index._agents.nostria.app. 3600 IN HTTPS 1 nostria.app. alpn="h2,h3" port=443
_catalog._agents.nostria.app. 3600 IN TXT "url=https://nostria.app/.well-known/ai-catalog.json"
```

## Key Design Decisions

### 1. Standalone Components Over Modules

Every component is standalone to enable:

- Tree-shaking
- Faster compilation
- Clearer dependencies

### 2. Signals Over RxJS for State

Signals provide:

- Simpler mental model
- Automatic dependency tracking
- Better Angular integration
- Fine-grained reactivity

### 3. Material-Derived Dialog Shell

`MaterialCustomDialogComponent` is the default shell for standard dialogs because it provides:

- Angular Material overlay, focus, and accessibility behavior without reimplementing dialog primitives
- Consistent Nostria styling for headers, actions, and mobile full-screen behavior
- Projected content slots so feature dialogs can customize content without duplicating shell markup
- A smaller maintenance surface than the older fully custom overlay system

### 4. Component-Based Right Panel

Instead of named router outlets:

- Preserves left panel state
- Simpler URL management
- Independent navigation stack
- Better performance

### 5. Region-Based Proxy Services

All backend services use regional routing:

- Lower latency
- Better reliability
- User proximity optimization

---

## Development Guidelines

### File Naming

- Components: `name.component.ts`
- Services: `name.service.ts`
- Interfaces: `name.interface.ts` or in `interfaces.ts`
- Tests: `name.spec.ts`

### Code Style

- **Prettier**: single quotes, CRLF
- **ESLint**: Angular ESLint rules
- **TypeScript**: Strict mode, no `any`

Minimum 16px to prevent iOS Safari auto-zoom on focus

Don't be afraid of adding global styles to "styles.scss" instead of doing component specific styles. This is to avoid duplicate and have more reuse.

### Component Best Practices

```typescript
@Component({
  selector: 'app-example',
  changeDetection: ChangeDetectionStrategy.OnPush,
  // No standalone: true needed (it's the default)
})
export class ExampleComponent {
  // ✅ Use input() and output()
  data = input.required<Data>();
  selected = output<Item>();

  // ✅ Use inject() for DI
  private service = inject(MyService);

  // ✅ Use signals for state
  items = signal<Item[]>([]);

  // ✅ Use computed for derived state
  activeCount = computed(() => this.items().filter((i) => i.active).length);

  // ❌ Don't use @HostBinding/@HostListener
  // ✅ Use host: {} in decorator instead
}
```

### Template Best Practices

```html
<!-- ✅ Use native control flow -->
@if (condition()) {
<div>Content</div>
} @for (item of items(); track item.id) {
<app-item [data]="item" />
}

<!-- ❌ Don't use structural directives -->
<div *ngIf="condition">...</div>
<div *ngFor="let item of items">...</div>

<!-- ❌ Don't use ngClass/ngStyle -->
<div [ngClass]="{'active': isActive}">...</div>

<!-- ✅ Use class/style bindings -->
<div [class.active]="isActive()">...</div>
```

### HTTP Requests

Always use `fetch` instead of `HttpClient`:

```typescript
// ✅ Correct
const response = await fetch(url);
const data = await response.json();

// ❌ Avoid
this.http.get(url).subscribe(data => ...);
```

### Testing

Nostria uses a comprehensive testing strategy with both unit tests (Karma/Jasmine) and end-to-end tests (Playwright).

**Unit Tests (Karma/Jasmine)**:

```bash
npm run test          # Run unit tests
```

**E2E Tests (Playwright)**:

```bash
npm run test:e2e          # Run all e2e tests
npm run test:e2e:ui       # Run with Playwright UI
npm run test:e2e:headed   # Run in headed browser mode
npm run test:e2e:debug    # Run in debug mode
npm run test:e2e:ai       # Run with AI-optimized settings (full artifacts)
npm run test:e2e:report   # View HTML test report
npm run test:e2e:codegen  # Generate tests via recording
```

**Other Tools**:

```bash
npm run lint          # Run linter
npm run format:check  # Check formatting
```

For complete E2E testing documentation, see [TESTING.md](TESTING.md).

---

## E2E Testing Architecture

### Overview

The E2E testing setup is designed for **AI/LLM-driven test automation**, with emphasis on:

- Structured output formats (JSON) for programmatic analysis
- Automatic screenshot and video capture
- Console log collection for debugging
- Semantic page analysis utilities

### Directory Structure

```
e2e/
├── fixtures.ts           # Extended test fixtures with AI utilities
├── global-setup.ts       # Pre-test setup (creates directories, metadata)
├── global-teardown.ts    # Post-test cleanup and summary generation
├── helpers/
│   └── ai-automation.ts  # AI-specific automation helpers
├── pages/
│   └── index.ts          # Page Object Models for all pages
└── tests/
    ├── home.spec.ts      # Home page tests
    ├── navigation.spec.ts # Navigation tests
    └── accessibility.spec.ts # Accessibility tests
```

### Test Artifacts

All test artifacts are stored in `test-results/`:

| Directory      | Contents                                 |
| -------------- | ---------------------------------------- |
| `screenshots/` | Named screenshots from tests             |
| `videos/`      | Video recordings (on failure by default) |
| `traces/`      | Playwright traces for debugging          |
| `logs/`        | Console log captures                     |
| `ai-states/`   | Page state snapshots for AI analysis     |
| `artifacts/`   | General test artifacts                   |

### AI Automation Features

The testing setup includes special utilities for AI-driven testing:

1. **Page State Capture**: Structured JSON containing all interactive elements, visible text, errors, and network requests
2. **Semantic Actions**: Natural language-like commands (`clickButton('Submit')`, `fillInput('Email', 'test@example.com')`)
3. **Console Log Collection**: Automatic capture of all console output for debugging
4. **Screenshot Helpers**: Named screenshots with timestamps

---

## Terminology

| Term        | Definition                                         |
| ----------- | -------------------------------------------------- |
| **Account** | User's identity within Nostria (can have multiple) |
| **User**    | Any Nostr user (not necessarily the current user)  |
| **Feed**    | Configured content stream with filters             |
| **Event**   | A Nostr protocol event (note, article, etc.)       |
| **Zap**     | Bitcoin Lightning payment via Nostr                |
| **Relay**   | WebSocket server for Nostr events                  |
| **Kind**    | Nostr event type number                            |

---

## References

- **Nostr Protocol**: https://github.com/nostr-protocol/nips
- **Angular**: https://angular.dev
- **Angular Material**: https://material.angular.io
- **Tauri**: https://tauri.app
- **Blossom**: https://github.com/hzrd149/blossom

---

_This document is the authoritative source for Nostria's architecture. AI assistants and developers should reference this when making changes to the codebase._
