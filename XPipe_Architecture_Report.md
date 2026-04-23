# XPipe Architecture & UX Exploration Report
**Source:** `/home/rollingtherock/dev-learn/xpipe` (open-core JavaFX desktop app, ~1,013 Java files)
**Scope:** Connection models, server lists, OS abstractions, actions/operations, frontend structure, and borrowable UI patterns for multi-server management.

---

## 1. Project Structure

XPipe is a Gradle multi-module project:

| Module | Path | Role |
|--------|------|------|
| `app` | `app/src/main/java/io/xpipe/app/` | JavaFX frontend, storage, hub, browser, actions, beacon API |
| `core` | `core/src/main/java/io/xpipe/core/` | Minimal shared types (`OsType`, `FilePath`, `SecretValue`, Jackson config) |
| `beacon` | `beacon/src/main/java/io/xpipe/beacon/` | HTTP API interface definitions (ServiceLoader-discovered) |
| `ext/base` | `ext/base/...` | Base extensions: hosts, identities, scripts |
| `ext/system` | `ext/system/...` | System integrations: Docker, Podman, LXC, Incus, SSH, AWS, K8s, etc. |
| `ext/proc` | `ext/proc/...` | Process control implementations (closed-source in distributed builds) |

---

## 2. Connection Models & Data Store Hierarchy

### 2.1 Root Abstraction: `DataStore`
**File:** `app/src/main/java/io/xpipe/app/ext/DataStore.java`

```java
@JsonTypeInfo(use = JsonTypeInfo.Id.NAME, property = "type")
public interface DataStore {
    List<DataStoreEntryRef<?>> getDependencies();
    default void checkComplete() throws Throwable {}
    default <DS extends DataStore> DS asNeeded() { ... }
}
```

XPipe uses a **capability-mixin** pattern rather than deep inheritance. `DataStore` is a Jackson-polymorphic interface with almost no methods. Behavior is added by implementing capability interfaces:

| Capability Interface | File | What It Adds |
|----------------------|------|--------------|
| `FileSystemStore` | `app/src/main/java/io/xpipe/app/ext/FileSystemStore.java` | `createFileSystem()` — exposes a file system |
| `ValidatableStore` | `app/src/main/java/io/xpipe/app/ext/ValidatableStore.java` | `validate()` — active connection/sanity test |
| `ExpandedLifecycleStore` | `app/src/main/java/io/xpipe/app/ext/ExpandedLifecycleStore.java` | `finalizeStore()` — cleanup on shutdown |
| `InternalCacheDataStore` | `app/src/main/java/io/xpipe/app/ext/InternalCacheDataStore.java` | `getCache(key, clazz, def)` / `setCache(key, val)` — transient runtime state |
| `StatefulDataStore<T>` | `app/src/main/java/io/xpipe/app/ext/StatefulDataStore.java` | `getState()` / `setState()` / `createDefaultState()` — persistent typed state auto-serialized to `state.json` |
| `SelfReferentialStore` | `app/src/main/java/io/xpipe/app/ext/SelfReferentialStore.java` | `getSelfEntry()` — resolves owning `DataStoreEntry` in registry |
| `NameableStore` | `app/src/main/java/io/xpipe/app/ext/NameableStore.java` | `getName()` — display name |
| `UserScopeStore` | `app/src/main/java/io/xpipe/app/ext/UserScopeStore.java` | `isPerUser()` — encryption/sync scope |

**Why this matters:** A concrete store (e.g., an SSH host or a Docker container) implements exactly the mixins it needs. There is no God class.

### 2.2 Session-Bearing Resources

**`SingletonSessionStore<T extends Session>`**
**File:** `app/src/main/java/io/xpipe/app/ext/SingletonSessionStore.java`

The core pattern for stores that own exactly one cached session:
- Caches session instance under key `"session"` in the store's transient cache
- Tracks `sessionRunning` and `sessionEnabled` booleans
- `startSessionIfNeeded()` — lazily creates/starts session, synchronized on store instance
- `stopSessionIfNeeded()` — tears down and clears cache
- Implements `SessionListener` so external process-death events update cached state

**`ShellStore`**
**File:** `app/src/main/java/io/xpipe/app/ext/ShellStore.java`

Specific application for shell-bearing resources. Extends `DataStore`, `FileSystemStore`, `ValidatableStore`, and `SingletonSessionStore<ShellSession>`.

Key methods:
- `shellFunction()` → returns `ShellControlFunction` (factory for `ShellControl`)
- `getOrStartSession()` — main entry point: checks cache validity, refreshes running state, restarts dead sessions, returns a `StubShellControl` wrapper
- `tempControl()` — creates a temporary non-cached shell for one-off commands
- Because it implements `FileSystemStore`, every shell store automatically exposes a file system via `ConnectionFileSystem`

**`ShellSession`**
**File:** `app/src/main/java/io/xpipe/app/ext/ShellSession.java`

- Wraps a `FailableSupplier<ShellControl>`
- `start()` creates the control, starts it, optionally starts an alive listener (for remote shells)
- `stop()` shuts down the shell control
- `checkAlive()` verifies process is running and can execute a simple `echo` command

### 2.3 Storage & Registry

**`DataStorage`** (central singleton registry)
**File:** `app/src/main/java/io/xpipe/app/storage/DataStorage.java`

- Holds `Map<DataStoreEntry, DataStoreEntry>` (identity by UUID) and `List<DataStoreCategory>`
- Maintains `identityStoreEntryMapCache` and `storeEntryMapCache` for fast reverse lookups
- `finalizeWithDependencies(entry)` — before updating/deleting, finds all entries that depend on the target (via `getDependencies()`) and calls `finalizeStore()` on them first, ensuring clean shutdown ordering
- Display parent hierarchy is built dynamically via `getDefaultDisplayParent()` and `getSyntheticParent()` (delegated to `DataStoreProvider`), not by explicit parent pointers
- Supports "break-out categories" — entries can create temporary sub-categories to flatten children into the category list

**`DataStoreEntry`** (persistent registry node)
**File:** `app/src/main/java/io/xpipe/app/storage/DataStoreEntry.java`

The stable wrapper around a `DataStore`:
- UUID, name, category UUID, validity state (`LOAD_FAILED`, `INCOMPLETE`, `COMPLETE`)
- `storeCache` (transient runtime cache), `storePersistentState` (typed durable state for `StatefulDataStore`)
- Loaded from disk via `fromDirectory(Path)`: reads `entry.json` (metadata), `store.json` (`DataStorageNode`), `state.json` (persistent state + usage timestamps)
- Writes back atomically via `writeDataToDisk()`
- `ref()` returns a typed `DataStoreEntryRef<T>` for dependency linking

**`DataStorageNode`** (snapshot pattern)
**File:** `app/src/main/java/io/xpipe/app/storage/DataStorageNode.java`

- Immutable value object wrapping a `JsonNode` plus metadata: `perUser`, `readableForUser`, `encrypted`
- `ofNewStore(DataStore)` creates a node from a store via Jackson
- `encryptNodeIfNeeded()` serializes and encrypts when writing to disk
- `parseStore()` converts JSON back to polymorphic `DataStore`

This means every `DataStoreEntry` carries two representations: the live `DataStore` object graph and the JSON snapshot for persistence/encryption.

### 2.4 Provider & Type System

**`DataStoreProvider`**
**File:** `app/src/main/java/io/xpipe/app/ext/DataStoreProvider.java`

Each store type (SSH, Docker, local, etc.) implements this to define creation UI, display, categorization, hierarchy, and actions:
- `getId()` / `getStoreClasses()` — identity
- `guiDialog(entry, storeProperty)` — creation/edit UI
- `getDisplayParent(entry)` / `getSyntheticParent(entry)` — tree nesting logic
- `getUsageCategory()` — `SHELL`, `COMMAND`, `SCRIPT`, `SERIAL`, `GROUP`
- `activateAction(entry)` / `launch(entry)` / `launchBrowser(...)` — default actions
- `customEntryComp(section, preferLarge)` — optional custom row renderer

**`DataStoreProviders`** (registry)
**File:** `app/src/main/java/io/xpipe/app/ext/DataStoreProviders.java`

- Loads all providers via `ServiceLoader` on the extended module layer
- Maps store classes to providers (`byStore(store)`)
- Registers Jackson subtypes for polymorphic deserialization

### 2.5 Host / Server Modeling

Hosts are not a single class but a **composition of capability interfaces**:

| Interface | File | Purpose |
|-----------|------|---------|
| `HostAddressStore` | `ext/base/src/main/java/io/xpipe/ext/base/host/HostAddressStore.java` | Has a `HostAddress` (primary + available addresses) |
| `HostAddressGatewayStore` | `ext/base/src/main/java/io/xpipe/ext/base/host/HostAddressGatewayStore.java` | Adds tunnel gateway dependency |
| `HostAddressTunnelStore` | `ext/base/src/main/java/io/xpipe/ext/base/host/HostAddressTunnelStore.java` | Combines host address with tunneling |
| `HostAddressIdentityStore` | `ext/base/src/main/java/io/xpipe/ext/base/host/HostAddressIdentityStore.java` | Adds credential identity |
| `HostAddressSwitchStore` | `ext/base/src/main/java/io/xpipe/ext/base/host/HostAddressSwitchStore.java` | Supports dynamic address switching |
| `AbstractHostStore` | `ext/base/src/main/java/io/xpipe/ext/base/host/AbstractHostStore.java` | Concrete grouping store; acts as a folder in UI (creation category `HOST`, usage `GROUP`) |

Concrete shell-bearing hosts implement `ShellStore` + relevant host interfaces. For example, `LocalStore` (`app/src/main/java/io/xpipe/app/ext/LocalStore.java`) implements `ShellStore`, `NetworkTunnelStore`, and `StatefulDataStore<ShellStoreState>`.

**Canonical complex example:** `IncusContainerStore` (`ext/system/src/main/java/io/xpipe/ext/system/incus/IncusContainerStore.java`)
- Implements `ShellStore`, `FixedChildStore`, `StatefulDataStore<NetworkContainerStoreState>`, `StartableStore`, `StoppableStore`, `PauseableStore`, `NameableStore`, `HostAddressGatewayStore`
- `shellFunction()` returns `ShellControlParentStoreFunction` — creates shell by executing into a container on a parent host
- Caches container runtime info (IP, running state) via `StatefulDataStore`

### 2.6 Hierarchy & Grouping Patterns

| Interface | File | Purpose |
|-----------|------|---------|
| `FixedHierarchyStore` | `app/src/main/java/io/xpipe/app/ext/FixedHierarchyStore.java` | Dynamically generates children (e.g., containers on a host). Key method: `listChildren()` |
| `FixedChildStore` | `app/src/main/java/io/xpipe/app/ext/FixedChildStore.java` | Child with stable ID. Key methods: `getFixedId()`, `merge()` |
| `GroupStore` | `app/src/main/java/io/xpipe/app/ext/GroupStore.java` | Wraps another store as parent. Key method: `getParent()` |

---

## 3. OS / Platform Abstractions

### 3.1 Core OS Type Enum
**File:** `core/src/main/java/io/xpipe/core/OsType.java`

```java
public interface OsType {
    Windows WINDOWS = new Windows();
    Linux LINUX = new Linux();
    MacOs MACOS = new MacOs();
    Bsd BSD = new Bsd();
    Solaris SOLARIS = new Solaris();
    Aix AIX = new Aix();
    OtherUnix UNIX = new OtherUnix();

    sealed interface Local extends OsType permits Windows, Linux, MacOs { ... }
    sealed interface Any extends OsType permits Windows, Linux, MacOs, Solaris, Bsd, Aix, OtherUnix { ... }
}
```

Uses Java sealed interfaces to distinguish:
- `Local` — OS types that can be the local desktop (Windows, Linux, macOS)
- `Any` — all types including remote-only ones (Solaris, BSD, AIX, generic Unix)
- `ofLocal()` detects local OS via `System.getProperty("os.name")`

### 3.2 Shell Dialect Abstraction
**File:** `app/src/main/java/io/xpipe/app/process/ShellDialect.java`

The shell dialect is the primary abstraction for OS-specific command adaptation. Key methods:
- `getOpenCommand()` — how to open files on this OS
- `getElevationCommand()` — sudo / doas / runas / etc.
- `getPrintEnvironmentVariableCommand(var)` — `echo $VAR` vs `echo %VAR%`
- `getSetEnvironmentVariableCommand(var, val)` — `export VAR=val` vs `set VAR=val`
- `getSystemServiceCommand(name, op)` — `systemctl` vs `service` vs `sc`
- `getFileExistsCommand(path)` — `[ -f path ]` vs `IF EXIST path`
- `getDirectoryExistsCommand(path)`
- `getPrintWorkingDirectoryCommand()`
- `getChangeWorkingDirectoryCommand(path)`
- `getShebang()` — `#!/bin/bash` vs `#!/bin/sh` vs `@echo off`

**`ShellDialects`** (registry)
**File:** `app/src/main/java/io/xpipe/app/process/ShellDialects.java`

- Discovers dialects via `ServiceLoader`
- `byName(name)` / `getOpenShellDialects()` / `getCompatibleDialects(OsType)`

### 3.3 Shell Control & Process Control
**File:** `app/src/main/java/io/xpipe/app/process/ShellControl.java`

`ShellControl` extends `ProcessControl` and is the runtime abstraction for an active shell session:
- `writeLine(String)` — sends command
- `view()` → `ShellView` — read stdout/stderr
- `getTtyState()` — PTY state
- `setElevationHandler(ElevationHandler)` — dynamic sudo escalation without restarting session
- `getParentControl()` — for nested shells (SSH jumps, containers)
- `setWorkingDirectory(WorkingDirectoryFunction)` — tracks current directory
- `withSourceStore(DataStore)` — tags the control with its originating store

**`ProcessControlProvider`** (abstract SPI)
**File:** `app/src/main/java/io/xpipe/app/ext/ProcessControlProvider.java`

Loaded via `ServiceLoader` in `AppExtensionManager`. Provides:
- `createLocalProcessControl(boolean stoppable)` — local shell
- `subShellEnvironment(ref, dialect)` — create subshell
- `command(parent, command, terminalCommand)` — run a command
- `elevated(ref)` — returns elevated version of a shell store
- `getEffectiveLocalDialect()` / `getNextFallbackDialect()` / `toggleFallbackShell()` — local shell selection
- `executeMcpCommand(sc, command)` — MCP integration

### 3.4 OS-Specific File System
**File:** `app/src/main/java/io/xpipe/app/process/OsFileSystem.java`

Wraps shell commands into file system operations. Uses `ShellDialect` to translate:
- `listDirectory(path)` → `ls -la` / `dir` adapted per dialect
- `fileExists(path)` → dialect-specific test command
- `mkdirs(path)` → `mkdir -p` / `mkdir`
- `chmod(path, perms)` → `chmod` / `icacls`

### 3.5 System State Detection
**File:** `app/src/main/java/io/xpipe/app/process/SystemState.java`

Captures remote system state:
- OS type and version
- Shell dialect
- Available commands (`which` results cached)
- User / home directory
- Sudo availability

This state is gathered once when a shell starts and cached on the `ShellControl`.

---

## 4. Actions / Operations & Remote Execution

### 4.1 Action Hierarchy

**`AbstractAction`**
**File:** `app/src/main/java/io/xpipe/app/action/AbstractAction.java`

Base action class with:
- `execute()` / `executeAsync()` — sync vs background execution
- `beforeExecute()` / `afterExecute()` — lifecycle hooks
- Busy state tracking

**`StoreAction<T extends DataStore>`**
**File:** `app/src/main/java/io/xpipe/app/hub/action/StoreAction.java`

- Holds a `DataStoreEntryRef<T>`
- `beforeExecute()` increments the entry's busy counter; `afterExecute()` decrements it
- `withRef(ref)` creates a copy of the action bound to a different entry
- Serializable via Jackson (inherits from `SerializableAction`)

**`BatchStoreAction`**
**File:** `app/src/main/java/io/xpipe/app/hub/action/BatchStoreAction.java`

- Wraps `List<AbstractAction>`
- Can run sequentially or in parallel (`parallel` flag)
- Used for multi-select operations

### 4.2 Hub Action Providers

Actions are not hardcoded; they are provided by `ActionProvider` implementations discovered via ServiceLoader.

**`HubLeafProvider<T>`**
**File:** `app/src/main/java/io/xpipe/app/hub/action/HubLeafProvider.java`

Single action for a store entry (e.g., "Open Terminal", "Start Container"):
- `isApplicable(ref)` — whether this action applies to the given entry
- `isDefault()` — whether this is the default double-click/Enter action
- `createAction(ref)` — builds the `StoreAction`
- `execute(ref)` — runs it

**`HubBranchProvider<T>`**
**File:** `app/src/main/java/io/xpipe/app/hub/action/HubBranchProvider.java`

Submenu action returning `List<HubMenuItemProvider<?>> getChildren(ref)`.

**`BatchHubProvider<T>`**
**File:** `app/src/main/java/io/xpipe/app/hub/action/BatchHubProvider.java`

Action applied to multiple selected entries:
- `execute(List<DataStoreEntryRef<T>> refs)` — runs batch
- `createBatchAction(refs)` — builds a `BatchStoreAction` from individual actions
- `runParallel()` — defaults to `false`; override for parallel execution

**`MultiStoreAction`**
**File:** `app/src/main/java/io/xpipe/app/hub/action/MultiStoreAction.java`

Base for actions that operate on multiple entries simultaneously (e.g., start all selected containers).

### 4.3 Action Exposure in UI

**`StoreEntryWrapper`**
**File:** `app/src/main/java/io/xpipe/app/hub/comp/StoreEntryWrapper.java`

Observable wrapper around `DataStoreEntry` that:
- Filters all `ActionProvider.ALL` into `majorActionProviders` (shown as inline icon buttons) and `minorActionProviders` (shown in context menu)
- `executeDefaultAction()` runs the first applicable `HubLeafProvider` marked `isDefault()`

**Context Menu Assembly**
**File:** `app/src/main/java/io/xpipe/app/hub/comp/StoreEntryComp.java`

`createContextMenu()` builds a categorized menu using `StoreActionCategory`:
- `CONFIGURATION` — rename, notes, freeze, color, tags, order
- `APPEARANCE` — icon, expand/collapse
- `DEVELOPER` — copy UUID, refresh, debug
- `DELETION` — delete, delete with children

### 4.4 Browser Actions (File Operations)
**File:** `app/src/main/java/io/xpipe/app/browser/menu/BrowserMenuProviders.java`

- `BrowserMenuItemProvider` — context menu item for files
- `BrowserMenuBranchProvider` — submenu
- `BrowserMenuLeafProvider` — leaf action
- `BrowserActionProvider` — toolbar/shortcut action
- `BrowserMenuProviders.getFlattened(model, entries)` recursively flattens the provider tree
- Shortcuts mapped via `BrowserFileListComp.prepareTableShortcuts()`

### 4.5 Extension Loading
**File:** `app/src/main/java/io/xpipe/app/core/AppExtensionManager.java`

- Determines extension directories (from local installation path)
- Loads base extension first (`ext/base`)
- Loads all other extensions from `ext/`
- Creates a new `ModuleLayer` over the boot layer
- Calls `ProcessControlProvider.init(extendedLayer)` and `ModuleLayerLoader.loadAll(extendedLayer)`
- Extensions are standard Java modules with `module-info.java` declaring `provides DataStoreProvider` and `provides BeaconInterface`

---

## 5. Frontend Information Architecture

### 5.1 Application Shell
**File:** `app/src/main/java/io/xpipe/app/comp/base/AppLayoutComp.java`

Root layout is a `BorderPane`:
- **Center**: `MultiContentComp` stack switching between Hub, Browser, Settings, etc. based on `AppLayoutModel.get().getSelected()`
- **Right**: `SideMenuBarComp` — vertical icon button bar for top-level navigation

Views are built using compositional "Comp" classes implementing `RegionBuilder` (not FXML). Primitives:
- `VerticalComp` / `HorizontalComp` / `StackComp`
- `ListBoxViewComp` — virtualized list
- `MultiContentComp` — switchable content pane
- `LeftSplitPaneComp` — split pane with left sidebar

### 5.2 Hub Layout (Connection List)
**File:** `app/src/main/java/io/xpipe/app/hub/comp/StoreLayoutComp.java`

Two-pane layout:
- **Left sidebar**: `StoreSidebarComp` — category tree + filter bar
- **Right**: `StoreEntryListComp` — scrollable list of store entries

**Category tree:**
**File:** `app/src/main/java/io/xpipe/app/hub/comp/StoreCategoryListComp.java`

Recursive tree of `StoreCategoryComp` rows with:
- Expand/collapse button
- Icon + name + entry count badge
- Context menu (add, rename, delete, move, sync settings)
- Color indicator

**Entry list:**
**File:** `app/src/main/java/io/xpipe/app/hub/comp/StoreEntryListComp.java`

Uses `ListBoxViewComp` to render `StoreSection` items. Each item is a `StoreSectionComp` containing:
- Expand/collapse button (for entries with children)
- `StoreEntryComp` row (icon, name, state, inline action buttons)
- Nested children list

### 5.3 Store Section Model (Hierarchical Tree)
**File:** `app/src/main/java/io/xpipe/app/hub/comp/StoreSection.java`

Builds the hierarchical tree dynamically:
- `createTopLevel(...)` filters root entries for the active category
- `create(...)` recursively creates child sections using `DataStorage.get().getStoreChildren(entry)`
- `shownChildren` / `allChildren` are `DerivedObservableList` chains with filtering and sorting applied

**File:** `app/src/main/java/io/xpipe/app/hub/comp/StoreViewState.java`

Central singleton state:
- `allEntries` — all connection wrappers
- `categories` — all category wrappers
- `currentTopLevelSection` — filtered/sorted tree for active category
- `batchMode` / `batchModeSelection` — multi-select state
- `activeCategory` — currently selected category

### 5.4 Store Entry Row Components

**`StoreEntryComp`** (abstract base)
**File:** `app/src/main/java/io/xpipe/app/hub/comp/StoreEntryComp.java`

Features:
- Icon with loading/busy overlay
- Editable name (`LazyTextFieldComp`)
- Tags, order index, pin icon, user icon
- State styling via CSS pseudo-classes (`failed`, `incomplete`)
- Inline button bar of major actions
- Batch selection checkbox (batch mode)
- Right-click context menu

**`StandardStoreEntryComp`** (full-size)
**File:** `app/src/main/java/io/xpipe/app/hub/comp/StandardStoreEntryComp.java`

**`DenseStoreEntryComp`** (condensed)
**File:** `app/src/main/java/io/xpipe/app/hub/comp/DenseStoreEntryComp.java`

Toggled by `AppPrefs.get().condenseConnectionDisplay()`.

### 5.5 File Browser
**File:** `app/src/main/java/io/xpipe/app/browser/BrowserFullSessionComp.java`

Layout:
- **Left sidebar**: `BrowserConnectionListComp` (mini hub bookmarks) + filter + transfer stage
- **Right**: `BrowserSessionTabsComp` — tabbed file system views with optional split-pane pinned tab

**Connection list in browser:**
**File:** `app/src/main/java/io/xpipe/app/browser/file/BrowserConnectionListComp.java`

Reuses hub tree model (`StoreSection.createTopLevel`) but renders via `StoreSectionMiniComp` — compact 28px-height rows.

**File listing:**
**File:** `app/src/main/java/io/xpipe/app/browser/file/BrowserFileListComp.java`

`TableView<BrowserEntry>` with responsive columns:
- Name (inline editing)
- Modified time
- Unix permissions (mode)
- Owner / group
- Size (human-readable)
- Columns hide based on table width

---

## 6. Beacon API (External Entrypoint)
**File:** `app/src/main/java/io/xpipe/app/beacon/AppBeaconServer.java`

Local HTTP server for external control:
- Port configured via `BeaconConfig.getUsedPort()` (default loopback)
- Uses `com.sun.net.httpserver.HttpServer` with fixed thread pool (5 threads)
- Auth: UUID secret written to local file; requests include `Authorization: Bearer <token>`
- CORS enabled when `enableHttpApi` preference is true
- Also mounts `/mcp` for Model Context Protocol support (`AppMcpServer`)

**Request handling:**
**File:** `app/src/main/java/io/xpipe/app/beacon/BeaconRequestHandler.java`

- Authenticates via `BeaconSession` token lookup
- Checks `AppOperationMode` (reject if shutting down)
- Deserializes JSON request bodies into `BeaconInterface$Request` inner classes
- Calls `beaconInterface.handle(exchange, body)`
- Serializes responses as JSON

**Interface definition:**
**File:** `beacon/src/main/java/io/xpipe/beacon/BeaconInterface.java`

- Abstract generic class; each endpoint is a subclass defining `getPath()`, `handle(exchange, request)`, plus inner `Request`/`Response` classes
- Discovered via `ServiceLoader`
- Flags: `requiresAuthentication()`, `requiresEnabledApi()`, `acceptInShutdown()`, `requiresCompletedStartup()`

**Example implementations:**
- `app/src/main/java/io/xpipe/app/beacon/impl/ConnectionAddExchangeImpl.java` — add connection
- `app/src/main/java/io/xpipe/app/beacon/impl/CategoryQueryExchangeImpl.java` — query categories
- `app/src/main/java/io/xpipe/app/beacon/impl/ActionExchangeImpl.java` — execute action

---

## 7. Notable UI Patterns Worth Borrowing

### 7.1 Capability-Mixin Data Model
Instead of a monolithic connection class, define small capability interfaces (`ShellStore`, `FileSystemStore`, `StatefulDataStore`, `ValidatableStore`) and let concrete types mix them. This keeps the core model small while allowing rich behavior where needed.

### 7.2 Stable Entry Wrapper + Mutable Store Snapshot
`DataStoreEntry` is the stable identity (UUID). The `DataStore` inside can change (edit connection details) while the entry wrapper stays constant. This separates identity from state and makes UI updates cheap.

### 7.3 Provider-Driven UI
The UI does not know about SSH vs Docker vs Local. It only knows `DataStoreProvider`. Each provider decides:
- How the entry looks (icon, name, custom row component)
- Where it sits in the tree (`getDisplayParent`)
- What actions it has (`HubLeafProvider` implementations)
- How it is created (`guiDialog`)

This makes adding a new connection type a matter of implementing the provider interface — no UI code changes required.

### 7.4 Hierarchical List with Dynamic Parent Resolution
The tree is not stored as a tree. It is computed dynamically:
1. `DataStorage` holds a flat set of entries
2. `DataStoreProvider.getDisplayParent(entry)` determines the parent
3. `StoreSection` builds the tree on demand
4. `StoreEntryListComp` renders it with expand/collapse

This allows flexible re-parenting without data migration.

### 7.5 Batch Actions with Parallel Support
`BatchHubProvider` + `BatchStoreAction` provide a clean pattern for multi-select operations. The batch provider builds individual actions, wraps them in a batch, and can choose to run them in parallel. Busy counters on each entry show per-item progress.

### 7.6 Session Lifecycle Decoupled from UI
`SingletonSessionStore` manages session lifecycle (start/stop/cache) independently of any UI component. The UI only observes `SessionListener` state changes. This prevents UI bugs from affecting connection stability.

### 7.7 Responsive File Browser Table
`BrowserFileListComp` uses a `TableView` where columns hide responsively based on available width. This is a practical pattern for dense information display in constrained spaces (like a TUI panel).

### 7.8 Local HTTP API for External Integration
The `BeaconInterface` pattern provides a typed, discoverable local HTTP API without heavy framework dependencies. Each endpoint is a self-contained class with request/response types and ServiceLoader discovery.

---

## 8. Exact File Index (Quick Reference)

### Connection & Store Models
- `app/src/main/java/io/xpipe/app/ext/DataStore.java`
- `app/src/main/java/io/xpipe/app/ext/ShellStore.java`
- `app/src/main/java/io/xpipe/app/ext/SingletonSessionStore.java`
- `app/src/main/java/io/xpipe/app/ext/ShellSession.java`
- `app/src/main/java/io/xpipe/app/ext/Session.java`
- `app/src/main/java/io/xpipe/app/ext/FileSystemStore.java`
- `app/src/main/java/io/xpipe/app/ext/ValidatableStore.java`
- `app/src/main/java/io/xpipe/app/ext/StatefulDataStore.java`
- `app/src/main/java/io/xpipe/app/ext/InternalCacheDataStore.java`
- `app/src/main/java/io/xpipe/app/ext/SelfReferentialStore.java`
- `app/src/main/java/io/xpipe/app/ext/FixedHierarchyStore.java`
- `app/src/main/java/io/xpipe/app/ext/FixedChildStore.java`
- `app/src/main/java/io/xpipe/app/ext/GroupStore.java`
- `app/src/main/java/io/xpipe/app/ext/NetworkTunnelStore.java`
- `app/src/main/java/io/xpipe/app/ext/LocalStore.java`

### Storage & Registry
- `app/src/main/java/io/xpipe/app/storage/DataStorage.java`
- `app/src/main/java/io/xpipe/app/storage/DataStoreEntry.java`
- `app/src/main/java/io/xpipe/app/storage/DataStoreEntryRef.java`
- `app/src/main/java/io/xpipe/app/storage/DataStorageNode.java`
- `app/src/main/java/io/xpipe/app/storage/DataStateHandler.java`
- `app/src/main/java/io/xpipe/app/storage/StorageListener.java`

### Provider System
- `app/src/main/java/io/xpipe/app/ext/DataStoreProvider.java`
- `app/src/main/java/io/xpipe/app/ext/DataStoreProviders.java`
- `app/src/main/java/io/xpipe/app/ext/ShellStoreProvider.java`
- `app/src/main/java/io/xpipe/app/ext/ProcessControlProvider.java`
- `app/src/main/java/io/xpipe/app/core/AppExtensionManager.java`

### Host / Server Abstractions
- `ext/base/src/main/java/io/xpipe/ext/base/host/AbstractHostStore.java`
- `ext/base/src/main/java/io/xpipe/ext/base/host/HostAddressStore.java`
- `ext/base/src/main/java/io/xpipe/ext/base/host/HostAddressGatewayStore.java`
- `ext/base/src/main/java/io/xpipe/ext/base/host/HostAddressTunnelStore.java`
- `ext/base/src/main/java/io/xpipe/ext/base/host/HostAddressIdentityStore.java`
- `ext/base/src/main/java/io/xpipe/ext/base/host/HostAddressSwitchStore.java`

### OS / Platform
- `core/src/main/java/io/xpipe/core/OsType.java`
- `app/src/main/java/io/xpipe/app/process/ShellDialect.java`
- `app/src/main/java/io/xpipe/app/process/ShellDialects.java`
- `app/src/main/java/io/xpipe/app/process/ShellControl.java`
- `app/src/main/java/io/xpipe/app/process/ProcessControl.java`
- `app/src/main/java/io/xpipe/app/process/SystemState.java`
- `app/src/main/java/io/xpipe/app/process/OsFileSystem.java`

### Actions / Operations
- `app/src/main/java/io/xpipe/app/action/AbstractAction.java`
- `app/src/main/java/io/xpipe/app/hub/action/StoreAction.java`
- `app/src/main/java/io/xpipe/app/hub/action/BatchStoreAction.java`
- `app/src/main/java/io/xpipe/app/hub/action/HubLeafProvider.java`
- `app/src/main/java/io/xpipe/app/hub/action/HubBranchProvider.java`
- `app/src/main/java/io/xpipe/app/hub/action/BatchHubProvider.java`
- `app/src/main/java/io/xpipe/app/hub/action/MultiStoreAction.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreEntryWrapper.java`

### Frontend / Hub UI
- `app/src/main/java/io/xpipe/app/comp/base/AppLayoutComp.java`
- `app/src/main/java/io/xpipe/app/comp/base/SideMenuBarComp.java`
- `app/src/main/java/io/xpipe/app/core/AppLayoutModel.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreLayoutComp.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreSidebarComp.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreEntryListComp.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreEntryComp.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StandardStoreEntryComp.java`
- `app/src/main/java/io/xpipe/app/hub/comp/DenseStoreEntryComp.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreSection.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreSectionComp.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreSectionMiniComp.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreCategoryListComp.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreCategoryComp.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreViewState.java`
- `app/src/main/java/io/xpipe/app/hub/comp/StoreFilter.java`
- `app/src/main/java/io/xpipe/app/comp/base/ListBoxViewComp.java`
- `app/src/main/java/io/xpipe/app/comp/base/MultiContentComp.java`

### Browser UI
- `app/src/main/java/io/xpipe/app/browser/BrowserFullSessionComp.java`
- `app/src/main/java/io/xpipe/app/browser/BrowserFullSessionModel.java`
- `app/src/main/java/io/xpipe/app/browser/file/BrowserConnectionListComp.java`
- `app/src/main/java/io/xpipe/app/browser/file/BrowserFileListComp.java`
- `app/src/main/java/io/xpipe/app/browser/file/BrowserFileListModel.java`
- `app/src/main/java/io/xpipe/app/browser/menu/BrowserMenuProviders.java`
- `app/src/main/java/io/xpipe/app/browser/action/BrowserActionProvider.java`

### Beacon API
- `app/src/main/java/io/xpipe/app/beacon/AppBeaconServer.java`
- `app/src/main/java/io/xpipe/app/beacon/BeaconRequestHandler.java`
- `beacon/src/main/java/io/xpipe/beacon/BeaconInterface.java`
- `app/src/main/java/io/xpipe/app/beacon/impl/ActionExchangeImpl.java`
- `app/src/main/java/io/xpipe/app/beacon/impl/ConnectionAddExchangeImpl.java`
- `app/src/main/java/io/xpipe/app/beacon/impl/CategoryQueryExchangeImpl.java`
