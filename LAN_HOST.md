# LAN Host and Desktop Clients

The LAN Host is the only desktop role that starts the LAN backend, WebSocket server, and LAN SQLite database. The separate Admin and Student clients only run a loopback renderer/proxy; they store the selected Host address and do not create or access a LAN database.

## Development setup

Install the existing project dependencies if they are not already installed, then build the role-specific renderers and backend:

```powershell
npm ci
npm ci --prefix server
npm ci --prefix admin
npm run desktop:build
```

Start the Host:

```powershell
npm run desktop:lan:dev
```

The Host status window shows its private IPv4 address and listening port (4173). Use **Set Up Administrator** for the one-time setup on the Host computer. After setup, use **Open Admin** to manage LAN accounts.

Start a remote Admin Client or Student Client:

```powershell
npm run desktop:admin:dev
npm run desktop:student:dev
```

Clients automatically search the local IPv4 network using a versioned UDP request/reply (`typetiles-lan-host`, protocol version 1) on UDP port 4175. The Host advertises only its service type, protocol version, availability, and HTTP port; no credentials or secrets are sent. A single compatible Host is health-checked and connected automatically. When multiple Hosts are available, choose one from the list. If none are found, the client retries discovery and offers **Advanced connection** as a manual fallback.

Before saving a discovered or manually entered Host, the client verifies `/health` and the `lan-host` application-mode header. It checks the selected Host periodically and resumes discovery after an interruption. API and WebSocket traffic are proxied through each client's loopback-only renderer server to the selected Host. Changing the selected Host clears the local session cookie.

For development, a host can also explicitly open its local Admin interface with `npm run desktop:host:admin:dev`. Do not use this flag for the separate remote Admin Client.

Allow inbound TCP port 4173 and UDP port 4175 on the Host firewall for the private network. Do not expose either port to public networks. LAN HTTP and WebSocket traffic is unencrypted; connect only over a trusted private network.

To keep a development validation run away from existing accounts, set a unique test data directory before launching all three roles. This override is honored only by unpackaged development builds when `NODE_ENV=test`:

```powershell
$env:NODE_ENV = "test"
$env:TYPE_TILES_TEST_DATA_DIR = Join-Path $env:TEMP ("TypeTiles-PhaseD-" + [guid]::NewGuid().ToString("N"))
npm run desktop:lan:dev
```

Set the same `TYPE_TILES_TEST_DATA_DIR` in the Admin and Student Client terminals. The Host, Admin Client, and Student Client each use a role-specific subdirectory.

## Data and authorization boundaries

- Offline Solo remains the default `npm run desktop:dev` mode and keeps its existing SQLite database and secret.
- LAN Host uses `typetiles-lan.sqlite` and `lan-jwt-secret` in its Electron user-data directory.
- The packaged Host checks the prior Type Tiles user-data locations for an existing LAN database or LAN secret and reuses that directory, preserving previously provisioned LAN accounts.
- Admin and Student Clients never start the backend, initialize SQLite, or store database files. Each stores only its selected private IPv4 Host address and port in its own user-data directory.
- Admin and Student Clients accept private IPv4 addresses only and require a healthy Type Tiles LAN Host. They do not fall back to localhost or an online service.
- LAN registration creates Students. The Host checks the current database role for protected HTTP and WebSocket operations; Admin role changes are enforced by the Host.
- The Host's one-time Administrator bootstrap is served only to its loopback Admin interface. It is not part of either remote client.
- Online accounts, Offline Solo accounts, and LAN accounts remain separate.

## Windows x64 installer preparation

The following commands build the renderers/backend and then generate distinct NSIS installers. They have not been run as part of this phase:

```powershell
npm run desktop:dist:lan-host
npm run desktop:dist:lan-admin
npm run desktop:dist:lan-student
```

Expected outputs:

- `release/lan-host/Type Tiles LAN Host Setup 1.0.0.exe`
- `release/lan-admin/Type Tiles LAN Admin Setup 1.0.0.exe`
- `release/lan-student/Type Tiles LAN Student Setup 1.0.0.exe`

Each package has a distinct application identity, launch wrapper, renderer resources, and output directory. Only the Host package contains the backend, SQLite production dependencies, and bundled Node runtime. These profiles do not target the existing Offline Solo installer at `release/Type Tiles Setup 1.0.0.exe`.
