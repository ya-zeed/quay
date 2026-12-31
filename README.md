# Quay

A canvas for a Docker stack: see every service and what it depends on, watch live
health, read logs, start and stop containers, and export a `docker-compose.yml`
for the production team.

## Run it

### With Docker (nothing else to install)

```bash
docker compose up -d --build
```

Then open http://localhost:4477 on the same machine. The canvas is kept in the
`quay-data` volume.

In this mode Quay only sees folders mounted into its container. To use **Deploy**
for services that build from source or mount relative folders, mount your project
folder at the same path it has on the host (see the comment in `docker-compose.yml`).
Importing, monitoring, logs and export need no extra mounts.

Files that Quay writes itself (`nginx.conf`, `mosquitto.conf`, the Caddyfile, a pasted
certificate) need no folder either: Quay puts their text inside the compose file it
deploys and Docker copies them into the container. This needs Docker Compose 2.23.1 or
newer, which the Quay image has.

**NanoMDM's CA certificate.** NanoMDM stops at start when its `-ca` file is missing.
Under the NanoMDM service's **Manage** tab, paste the certificate, or take it from a
running step-ca on the same canvas with one click. Quay delivers it to the path the
start command reads and adds it to the handoff bundle as `nanomdm-ca.pem`.

**NanoMDM 0.9 and newer** read `NANOMDM_STORAGE`, `NANOMDM_STORAGE_DSN` and
`NANOMDM_STORAGE_OPTIONS` from the environment and add them to the matching flags. A
variable with one of those names next to its flag stops NanoMDM with "must have same
number of storage and DSN flags". New cards call the variable `MDM_STORAGE_DSN`; for an
older card, the Manage tab offers the rename.

**NanoMDM's database.** NanoMDM takes its database address from the `-storage-dsn` flag
of its start command, not from `DATABASE_URL`. On the PostgreSQL card, **Manage** →
create the database and the user, then **Connect a service** → the NanoMDM card: Quay
writes the address to the variable the flag reads and adds `sslmode=disable`. NanoMDM
does not create its tables; load the `schema.sql` from NanoMDM's `storage/pgsql` folder
into a new database once.

### With Node.js

Needs Node.js 20 or newer, and Docker running for live status (the canvas and the
export work without it).

- **macOS:** double-click `Quay.command`.
- **Windows:** double-click `Quay.bat`.
- **Linux, or by hand anywhere:**

```bash
npm install
npm run build
npm start
```

Then open http://localhost:4477 on the same machine.

### From another computer

Without a password, Quay only answers on the machine it runs on, because whoever can
reach it controls Docker. Two ways to open it from elsewhere:

- **SSH tunnel (nothing to configure):** forward the port and browse to
  http://localhost:4477 locally.

  ```bash
  ssh -L 4477:localhost:4477 user@that-machine
  ```

- **Password login:** set `QUAY_PASSWORD` (8 characters or more) and let Quay listen
  on the network. With Node: `QUAY_PASSWORD=... QUAY_HOST=0.0.0.0 npm start`. With
  Docker: uncomment the `environment` and `ports` lines in `docker-compose.yml`.
  Five wrong passwords lock sign-in for a while. Quay itself speaks plain HTTP, so
  use this on a network you trust or put an HTTPS proxy in front of it.

Quay refuses to listen on the network without a password.

Quay finds Docker on its own (the unix socket on macOS and Linux, the named pipe on
Windows). Set `DOCKER_HOST` to point it somewhere else.

## What it does

- **Many stacks**: each stack is its own canvas and its own Docker Compose project.
  The arrows next to the stack name in the top bar list them with how many of their
  containers run, and hold **New stack**, **Duplicate this stack** and **Delete this
  stack**. A new stack starts empty or as a copy; a copy has no containers of its own
  and publishes the same host ports, so change those before running both. Deleting a
  stack deletes its canvas only: its containers and data stay until you remove them.
  Two stacks cannot share a name. The address bar carries the open stack, so two
  browser tabs can show two stacks.
- **Canvas**: each service is a card showing state, published ports, CPU and memory.
  Drag from a card's right edge to the service it depends on. Select a line and press
  Delete to remove it. Undo and redo with Ctrl/Cmd+Z and Shift+Ctrl/Cmd+Z.
- **Right-click**: a card (logs, terminal, start, stop, redeploy, duplicate, remove),
  a link, or empty canvas (add a service where you clicked, import, tidy up).
- **Select several**: Ctrl/Cmd+A selects every card, Shift+drag draws a box,
  Ctrl/Cmd+click adds one. Drag any selected card to move them together, press Delete
  to take them off the canvas, or right-click for start, stop, restart and deploy.
- **Three-tier view** (optional): the Tiers button lines the canvas up as presentation,
  application and data tiers, each in its own frame. Quay picks a service's tier from
  its kind; change it in the service's settings or by right-clicking the card. New
  services land in their tier. Switching the view off only removes the frames. It is
  a canvas setting and never reaches the compose file.
- **Search**: Ctrl/Cmd+K finds any service or action. Ctrl/Cmd+D duplicates the
  selected service with its own name, ports and volumes.
- **Ready-made services**: Add service opens a searchable list, grouped by purpose:
  NestJS, Angular, Node.js and PHP apps; PostgreSQL, MySQL, MariaDB, MongoDB, MinIO
  and Redis; MQTT, RabbitMQ and NATS; nginx and the HTTPS proxy; Adminer, pgAdmin, Redis
  Insight, Mailpit, Gotenberg and Meilisearch; Grafana and Prometheus; Keycloak,
  step-ca and NanoMDM. Each comes with its image, ports, volumes, variables and a
  health check, and a new one never takes a host port another card already uses.
- **Manage tab**: users, passwords and connections for the well-known services.
  - PostgreSQL, MySQL and MariaDB: list, create and delete databases and users in the
    running database, change a password (Quay updates the variable too), give a user
    access to a database.
  - Redis: set, change or remove the password. Quay puts it into the start command, the
    health check and the `redis://` addresses of the services that use it; see keys,
    memory and persistence, save a snapshot, delete every key.
  - MQTT: Quay writes the Mosquitto configuration. Choose whether a login is required,
    switch the WebSocket listener, and add users; each user is a secret variable, so
    the same users exist on production. **MQTTS**: turn on the encrypted listener on
    8883 with a self-signed certificate Quay makes for the names you list, or paste a
    certificate and key of your own (from step-ca, for example); keep or close the
    unencrypted listener. The certificate travels as two variables, the key as a
    secret. Connected services get an `mqtts://` address with the user and password.
  - Every database, cache and broker: **Connect a service** writes the address into
    another service as one URL or as separate host, port, user and password variables,
    and draws the link. Values are references, so a password changed later follows.
    For MinIO it writes an S3 endpoint (`S3_ENDPOINT=http://minio:9000`) for the AWS
    SDK, or with **The MinIO client** the separate `MINIO_ENDPOINT` (host name alone),
    `MINIO_PORT` and `MINIO_USE_SSL` that the `minio` package needs.
  - NestJS and Node.js: point the app's OpenTelemetry exporter at a collector on the
    canvas, or add the keys for NestJS Observe (a hosted service: telemetry leaves
    your servers).
- **Simulators** (Add service → Simulators): an Apple server, a Google server, an
  iPhone, a Samsung and a Windows PC, to see whether your settings arrive and whether your server
  gets data back. See [Simulators](#simulators).
- **Traffic tab** (MQTT and MinIO): what goes through, live. For a broker, every topic with
  its messages, and clients coming and going; search by text or by a filter such as
  `mdm/+/+/cmd`. For MinIO, every request with its bucket, file, status, size, time and the
  service it came from. It goes on while you use other tabs, and nothing is saved. The
  broker shows only the topics the login may read, and MinIO does not show file contents.
- **SigNoz**: Add service → SigNoz walks through generating SigNoz's compose file with
  its own tool (Foundry) and importing it. Import takes the folder the file is in, so
  the configuration files it mounts are found, and adds its services next to yours.
- **Images on this machine**: Add service → From an image on this machine lists every
  image Docker already has, with size, age and what uses it. Adding one fills in the
  ports and volumes the image declares. The same list sets the image of an existing
  service from its settings.
- **Docker on this machine** (the Docker pill in the top bar): everything the engine
  holds, whichever stack made it.
  - **Overview**: engine version, processors, memory, and how much disk images,
    containers, volumes and the build cache take, with what a cleanup would free.
  - **Clean up**: shows by name the stopped containers, unused images, idle networks
    and build cache it would remove; nothing goes until you tick and confirm.
    Volumes are never part of a cleanup.
  - **Containers**: every container, also those outside Quay. Start, stop, restart,
    logs, details as Docker reports them, remove, one by one or several at once.
  - **Images**: remove an image, and **Check for updates**, which asks each image's
    registry whether its tag now points at a newer image. A service on the canvas
    with a newer image gets a "Pull and redeploy" button. This is the only place
    Quay makes Docker contact a registry without a deploy, and only on that click.
    It sends the names of the images listed, also of images built here, so filter
    the list first to check only some.
  - **Volumes** and **Networks**: size, who uses them, which are orphaned, and
    removal one at a time.
- **My templates**: right-click a service → Save as a template. It then appears in
  Add service, in every stack, set up exactly as it was. A service made from it gets
  its own name, host ports and volumes.
- **Backup and restore** (the stack menu): one JSON file with every stack and
  template, to move to another machine or keep safe. It holds passwords the same way
  the canvases do. Restore adds the stacks from the file, or replaces the ones with
  the same name after you tick them.
- **Import**: read the containers already running on this machine, or paste an
  existing compose file. Settings Quay has no field for (networks, labels, ...) are
  kept and written back on export.
- **Live state**: Docker's own events update the canvas within a second. Crashes,
  restart loops, failing health checks, broken dependencies and host ports held by
  another container are listed as problems. A toast (and, if you switch on the bell,
  a desktop notification) tells you when a service goes down or recovers.
- **Checks from outside**: Quay calls a service's HTTP, HTTPS, TCP or TLS port itself,
  so it notices a container that is running but not answering. This covers images
  with no shell (NanoMDM), where Docker's own health check cannot run. The port has
  to be published (Public or Local only) for Quay to reach it.
- **Certificate expiry**: HTTPS and TLS checks read the certificate chain and warn
  before a certificate expires. Short-lived certificates that renew on their own
  (step-ca, Caddy) only raise a warning when renewal has clearly stopped.
- **Drift**: a card is marked "changed" when its settings differ from the container
  that is actually running, with the differences listed and a button to redeploy.
- **Stuck on Starting**: a service stays on "Starting" until its health check passes.
  Quay shows what the check answered, and says so when the check calls a port the
  service does not listen on. Settings can write a check for you (port answers, HTTP
  answers, HTTPS answers). The NestJS and Node.js templates check the port named by
  the `PORT` variable, so they work on HTTP or HTTPS and whatever the routes are.
- **Activity and history**: what started, stopped or changed health in the last hour,
  and an hour of CPU, memory and network charts per container. Sampling runs on the
  server, so the charts survive a page reload.
- **Logs and terminal**: live, filterable, downloadable logs, and a shell inside any
  running container that has one.
- **Deploy and tear down**: `docker compose up -d` for the canvas, with options to
  pull newer images, rebuild from source or recreate everything; remove one
  container, or the whole stack (data volumes only when you ask).
- **HTTPS proxy**: add the proxy service, give it routes (domain and optional path to
  a service), and Quay writes the Caddyfile. Caddy obtains certificates on its own.
  In the production export, services behind the proxy stop publishing their own port.
- **nginx**: add the nginx service and give it routes (a path such as `/api`, and
  optionally a domain, to a service). Quay writes `nginx.conf`: WebSockets pass
  through, addresses with no route are served from `/usr/share/nginx/html`, and
  nginx keeps running and finds a service again after that service is recreated. It
  listens on plain HTTP; put the HTTPS proxy in front for certificates. Services
  linked to nginx on the canvas are listed with their ports, ready to add as routes,
  and a route can name the port nginx listens on, to give a service a port of its
  own (Quay publishes it).
- **Export compose**: a production file (local-only ports left out, registry images
  instead of builds, log rotation) or a local file. Docker Compose itself checks the
  result, and a list of checks shows what to fix first.
  - **One env file per service**: each service reads `env/<service>.env`, and the
    compose file holds no values. A secret that a start command or health check uses
    is the one thing still read from the `.env` next to the compose file, because
    only that file feeds `${NAME}` in compose.
  - **Edit an env file for production**: open `env/<service>.env` or `.env` in the
    export window and click **Edit**. What you change is kept as a production value:
    the downloads and the USB release use it, the canvas and this machine keep their
    own. A service that refers to a changed value (a database URL built from the
    password) gets the new one. **Use the canvas values** undoes the edits of a file.
  - **What the server team gets**: a compose file with only the services in it, and next to
    it `start.sh`, `env/` (one file of variables for each service), `config/` (generated
    configuration), `setup/` (what runs once) and `DEPLOY.md`, one page with the services,
    the ports and the everyday commands. `sh start.sh` checks the server, says what is
    missing, starts or updates everything, and waits until it is up.
  - **One script (.sh)**: the same files inside one shell script, for a server that can pull
    the images. `sh deploy-<stack>.sh` writes them and runs `start.sh`. Run it again to
    update; the data stays. With the passwords left out, its first run says which files to
    fill in and later runs keep them.
  - **Download the files (.zip)**: the same files in a folder, with every password written as
    `__FILL_IN__`.
- **USB release** (in the export window): for a server without internet. Pick a tag;
  Quay finds the image each service runs, tags it `<stack>/<service>:<tag>`, saves
  them all with `docker save`, and gives you one `.tar` with the images, the same files
  as above, `IMAGES.txt` and `install.sh`. On the server: `tar -xf <file>`, `cd <folder>`, `sh install.sh`. The
  script loads the images and runs `start.sh`; nothing is pulled or built. You
  choose whether the real passwords travel in the release; without them the script
  stops until every `__FILL_IN__` is replaced. A service built from source must have
  been deployed once, so there is a tested image to ship. Each release leaves its
  tagged images on this machine; remove old ones with `docker rmi` when disk runs low.
- **Run once** (Settings of a service): commands that must happen exactly once per
  server, such as seeding a database or adding a provisioner to step-ca. Each runs in
  a container of its own with the service's image, variables and storage, before the
  service starts or after it is up. What is done is remembered in the `quay-once` volume
  and skipped later, and is forgotten when the data is deleted. A task that fails runs
  again next time. To run one again on purpose, rename it. In an export each task is a
  small file in `setup/` that `start.sh` runs, so the compose file stays clean; a password
  is never written there, only the name of the variable that holds it. The image needs a
  shell.

Write `${{postgres.POSTGRES_PASSWORD}}` in a variable to reuse another service's
value; it is resolved when the file is generated.

## Simulators

They show whether the settings arrived and whether each side answers with data. They
do not run iOS or Android. The card has a light per question; the Simulator tab says
yes, no or not yet for each, and lists what arrived and the conversation.

| Simulator | What it does |
| --- | --- |
| Apple server | The push service (APNs, HTTP/2 with your push certificate or p8 token), device assignment (the DEP API), Apps and Books licences (VPP v2 and the legacy API, with notifications) and iTunes app lookup. |
| Google server | Service-account sign-in, the Android Management API (policies, enrolment tokens, devices, commands) and Firebase messages (FCM v1). |
| iPhone | Enrols in NanoMDM or from an enrolment profile (SCEP included), waits for a push, takes profiles, apps, commands and declarations, and answers. |
| Samsung | Enrols with an Android Management enrolment token, applies the policy, carries out commands, receives Firebase messages, and reports back. |
| Windows PC | Enrols from an `ms-device-enrollment:` link (MS-MDE2, sign-in page included), checks in over OMA-DM with its certificate, keeps settings, downloads and checks packages, and answers. Plays the server's own agent too, once it is installed, over long-polling or MQTT. |

1. Add the simulators. The phones are linked to their servers, and the iPhone to NanoMDM.
2. In the Apple or Google simulator's tab, press **Send it here** next to NanoMDM or
   your backend. Inside that container the real names (`api.push.apple.com`,
   `androidmanagement.googleapis.com` and so on) then lead to the simulator, so your
   code and settings stay as they are. Until you do this, nothing of yours is moved.
3. Deploy, then send a profile, a policy or a message from your server as usual.

Good to know:

- In the three-tier view the simulators sit in a frame of their own under the tiers.
- Under a service that is sent to a simulator, its tab lists the addresses in that service's
  variables and where each leads: to the simulator, to a service on the canvas, or still
  outside. An address such as `https://mdm.example.com` leads to that server, not to the
  NanoMDM on the canvas; use `http://nanomdm:9000` while testing.
- Every App Store number is accepted, with 100 licences. Names and bundle IDs are made up,
  except for Pages, Numbers and Keynote, because only the App Store knows the real ones.
  An app sent with a device licence installs only when the phone was given one.
- **Never in production.** Exports for production and USB releases leave out the
  simulators, their lines and their certificate.
- While a service is sent to a simulator, it does not reach real phones. **Back to
  Apple** or **Back to Google** and a deploy undo that.
- NanoMDM must accept the simulated iPhone. When you pasted your CA certificate under
  Manage, Quay adds the simulator's to it. When the certificate is in a mounted folder,
  the iPhone's tab offers to accept only the simulated phones on this machine.
- The simulators' certificate authority is made once per install. Go and Node.js
  services trust it by themselves; PHP, Python and Java may need it added:
  `/etc/ssl/certs/quay-simulator-ca.pem` in the container.
- **A server that wants a certificate before enrolling** (401 or 403 from your enrolment
  address): press **Attest with step-ca** in the iPhone's tab. The phone then goes through
  ACME device attestation with the step-ca on the canvas, and shows the certificate over
  mTLS, or in a header you name. step-ca gets a provisioner called `quay-simulator` for
  this, because its usual one accepts only attestations signed by Apple. The phone also
  sends `x-apple-aspen-deviceinfo`, signed with that certificate. Your server and
  NanoMDM have to trust the root of that step-ca. Use it on a step-ca for testing only.
- NanoMDM does not create its own PostgreSQL tables, and answers every request with an
  error until they exist. Its Manage tab and the simulators' tabs then offer **Create the
  tables**. When another application has tables with the same names (`users`, `devices`),
  Quay offers a separate database instead. This is for the database on this machine: the
  one in production needs its tables too (`server/nanomdm-schema.sql`).
- An address of this machine in your settings, such as `https://192.168.1.20:3333`, leads the
  simulators to the service on the canvas that publishes that port, when nothing answers
  there from inside Docker.
- **A server that wants the MDM server token from Apple Business Manager** (`.p7m`): give the
  server certificate to the Apple simulator's tab instead of Apple, and upload the file it
  returns. The content token for apps (`.vpptoken`) is there as well.
- **A server that wants an APNs certificate for its CSR**: give the CSR to the Apple simulator's
  tab and upload the certificate it returns. It works with the simulator only.
- **A server that shows a sign-in page before it gives the profile**: the iPhone's tab offers
  to open that page in your browser. Sign in there, then give the downloaded `.mobileconfig`
  to the phone.
- **The Windows PC** is linked to the service that has the variables of a Windows MDM server,
  or to the one you pick in its tab. Paste an enrolment link there. The public address in
  the link then leads to that service, and the agent's broker to the MQTT broker the
  service uses, so your settings stay as they are. It checks in every minute instead of
  every 8 hours. Installs only download and check the package; nothing is run. The agent
  part speaks one agent's language, and other servers may have a different agent or none.
- A backend outside Docker can call the simulators directly: Apple's DEP API at
  `http://localhost:8180`, Google at `http://localhost:8181`.
- Not covered: Pub/Sub over gRPC (the Google simulator can push notifications to an
  address instead), Managed Google Play, Apple's own signature on an attestation, and whether Apple or
  Google would accept your real certificate or account. The simulator cannot check a
  signature made with a real account's key.

## Develop

`npm run dev` runs the server and Vite together (open http://localhost:5173).
`npm test` runs the tests. `node scripts/compose-cli-check.mjs` feeds the
generated files to `docker compose config`. `node scripts/engine-check.mjs` tries
the engine pages against a real Docker, touching only things it labels `quay.test=1`.

- `server/` Express server, the Docker Engine client, outside checks, metrics
  sampling, the terminal bridge and the optional login.
- `shared/` compose converter, drift comparison, deploy notes, templates and status
  rules, used by server and browser.
- `src/` the React interface (React Flow canvas).
- `simulators/` the programs of the simulated servers and phones, plain Node with no packages.
  They run in their own containers.
- `data/simulator-ca.json` the certificate authority the simulators share, private key included.
- `data/templates.json` the user's own service templates.
- `data/stacks/<id>.json` the saved canvases, one file per stack. Secret values are stored here in plain text. A `data/stack.json` from an older Quay is copied in as the first stack and left where it is.
