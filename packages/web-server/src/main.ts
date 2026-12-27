// The Aico web server: `node dist/aico-web.mjs`. Settings come from the
// environment and project.identity.json (config.ts). With a command
// (`tsession`, `tclaude`, `tcodex`) the same bundle is the terminal CLI.

import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  agentDbPath,
  ChatSessions,
  openAgentDb,
  readModelHealth,
  refreshModelAuth,
  tetherPush,
} from '@aico/agent'
import { guestAction, guestTask, listGuests, proxmoxFrom, setGuestOnboot } from '@aico/fleet/power'
import { pveRequest } from '@aico/fleet/proxmox'
import { loadCaptureTypes } from '@aico/notes/capture-types'
import { NotesStore, notesDbPath } from '@aico/notes/db'
import { execRunner, PreviewJobs } from '@aico/notes/heic'
import { extract } from '@aico/notes/vision-extract'
import { realRunners } from '@aico/notes/vision-extract/runners'
import { coordinationDir } from '@aico/shared/data-dir'
import { machineId, StatusStore, statusDbPath } from '@aico/status'
import { openTasksDb, Registry, tasksDbPathFromEnv } from '@aico/tasks'
import { TetherClient } from '@aico/tether-client'
import { registerAgentCoordination } from './agent-coordination'
import { buildApi, registerTimeApi } from './api'
import { AppApi } from './app-api'
import { PhoneRegistry } from './app-phones'
import { Asks, validateAsk } from './asks'
import { registerAwayRoutes } from './away'
import { Background } from './background'
import { registerBackupRoutes } from './backups'
import { BuiltinMonitors } from './builtin-monitors'
import { CanaryEvents, createCanaryServer, registerCanaryRoutes } from './canary'
import { CanaryPoller } from './canary-poll'
import { CaptureRouter } from './capture-router'
import { registerChangeRoutes } from './changes'
import { chatStarter, setChatActivityHook } from './chat'
import { readChatAttachments } from './chat-attachments'
import { CLI_COMMANDS, runCli } from './cli'
import { registerCloudflareReaders } from './cloudflare-readers'
import { type HubFleetIdentity, registerCollabRoutes } from './collab'
import { createCollabCloudflareClient, loadCollabCloudflareConfig } from './collab-cloudflare'
import {
  collabReleaseStatus,
  type PeerReleaseSnapshot,
  toPeerReleaseSnapshot,
  wakeQueuedCollabInstall,
} from './collab-release'
import { CollabStateSync } from './collab-state-sync'
import { HISTORY_LINES, loadConfig } from './config'
import { registerContextRoutes } from './context'
import { WebStore } from './db'
import { registerDigestRoutes } from './digest'
import { ExtractWorker } from './extract-worker'
import { registerGrantRoutes, syncPhoneApprovals } from './grants'
import { createGuestTeamClient } from './guest-team'
import { hubMachines } from './hub-machines'
import { registerLoginActions } from './login-actions'
import { registerLoginRoutes } from './logins'
import { MachineReports } from './machine-reports'
import { MachinesService, registerMachineRoutes } from './machines'
import { registerMail } from './mail'
import { registerMemoryRoutes } from './memory-routes'
import { milestoneReminders, reviewMilestone } from './milestone-review'
import { registerMockupRoutes } from './mockups'
import { MODEL_REPAIR_PREFIX } from './model-health'
import { Monitors, registerMonitorRoutes } from './monitors'
import { NeedsYouRouting } from './needs-you-routing'
import { registerReminderRoutes, reminderNotice } from './note-reminders'
import { registerExportRoutes } from './notes-export'
import { phoneLocalOff, registerNotificationRoutes } from './notifications'
import {
  holdingFor,
  NOTICE_FIRST_SYNC_MS,
  NOTICE_PEER_ALIVE_PASSES,
  NotifyHub,
  tetherAsks,
} from './notify'
import { NotesOwner } from './owners/notes'
import { PortfolioAiOwner } from './owners/portfolio-ai'
import type { OwnerAdapter } from './owners/types'
import { VehiclesOwner } from './owners/vehicles'
import { Places } from './places'
import {
  baseDomainFromHost,
  registerPreviewRoutes,
  resolvePersonalAgentBrowserUrl,
} from './previews'
import { projectMilestones, registerMilestones } from './project-milestones'
import { registerProjectRecords } from './project-records'
import { registerProjectSetupRoutes } from './project-setup'
import { registerProjectTeam } from './project-team'
import { registerProjectWorkflows } from './project-workflows'
import { ProjectsService, registerProjectRoutes } from './projects'
import { registerProviderUpdateRoutes } from './provider-updates'
import { registerRecoveryLogins } from './recovery-logins'
import { reviewRecovery } from './review-recovery'
import { registerRoutineRoutes } from './routines'
import { createWebServer } from './server'
import { createServiceAppsServer } from './service-apps'
import { primaryAnswers, primaryUrl } from './service-primary'
import { ServiceUnits } from './service-units'
import { registerServiceRoutes } from './services'
import { SessionControl } from './session-control'
import { registerSetupAssist, wakeSetupSupport } from './setup-assist'
import { registerSharedPageRoutes } from './shared-pages'
import { Shows } from './shows'
import { monitoredSites, reportSiteChanges, siteId } from './site-monitoring'
import { registerSnoozeRoutes } from './snoozes'
import { createStaticSite } from './static'
import { registerStatusRoutes, startSelfRows } from './status'
import {
  registerStatusActions,
  StatusRuns,
  statusNotice,
  sustainedKey,
  sustainedNotice,
} from './status-actions'
import { registerStatusAssets } from './status-assets'
import { discoverInventory } from './status-inventory'
import { recoveryProject } from './status-recovery-config'
import { liveTeamRole, registerSyncRoutes, startSync } from './sync/start'
import { TerminalHub } from './terminal'
import { listTools } from './tether'
import { ThermalGuardDelivery } from './thermal-guard'
import { TimeActivityRecorder } from './time'
import { registerTimelineShare } from './timeline-share'
import { registerTrayRoutes } from './tray'
import { registerUsageRoutes } from './usage-routes'
import { loadUsersConfig, type RequestUser, UserDirectory } from './users'
import { collectWorkNotes } from './work-journal'

function serve(): void {
  const config = loadConfig()
  const store = new WebStore(config.dbPath, { hostName: config.hostName })
  const notes = new NotesStore(notesDbPath(config.dataDir), {
    hostName: config.hostName,
    revisionWindowMs: config.notes.revisionWindowMs,
  })
  const registry = new Registry(openTasksDb(tasksDbPathFromEnv(process.env)))
  const status = new StatusStore(statusDbPath(config.dataDir), Date.now, {
    retiredProjects: () => registry.retiredIds(),
    server: true,
    settleMs: config.status.settleMs,
  })
  // Status rows name the machine by its short host name, as every other writer does.
  const machine = machineId()

  const tether = new TetherClient(config.tetherSocket)
  // The paired phones: the sender and the app's API share the file.
  const phones = new PhoneRegistry(config.notify.devicesFile, undefined, syncPhoneApprovals)
  const builtins = new BuiltinMonitors(
    store,
    monitoredSites(status.read().rows, store.noticeChoices()),
  )
  const noticeChoices = { choice: builtins.choice }
  const notify = new NotifyHub({
    choices: noticeChoices,
    config: config.notify,
    dataDir: config.dataDir,
    publicHost: config.publicHost,
    machine,
    hostName: config.hostName,
    status,
    tether,
  })
  let monthly: ((project: string, owner: string) => Promise<void>) | undefined
  const directory = loadUsersConfig(config.usersFile)
  const missingDirectory =
    !directory && (Boolean(process.env.AICO_USERS_CONFIG?.trim()) || store.hasSharedAccessHistory())
  if (missingDirectory)
    console.warn(
      '[aico-web] Remote access paused. Restore the missing users file and restart Aico.',
    )
  const users = new UserDirectory(directory, missingDirectory)
  const timeRecorder = new TimeActivityRecorder({
    store,
    registry,
    users: () => users,
  })
  const sessionControl = new SessionControl({ localHostName: config.hostName })
  const terminals = new TerminalHub({
    sessionControl,
    tether,
    historyLines: HISTORY_LINES,
    touched: (id) => store.touchLink(id),
    sessionOwner: (id) => store.sessionOwner(id),
    sessionLinked: (id) => !!store.getLink(id),
    localHostName: config.hostName,
    onActivity: (event) => {
      timeRecorder.record(event)
    },
  })
  const thermal = new ThermalGuardDelivery({
    machine,
    status,
    store,
    tether,
    notices: notify.notifier,
    publicHost: config.publicHost,
  })
  const shows = new Shows({ tether })
  const blobsDir = join(config.dataDir, 'blobs')
  const needsYou = new NeedsYouRouting(config.hostName, users, store, sessionControl)
  const asks = new Asks({
    routing: needsYou,
    tether,
    publicHost: config.publicHost,
    notices: notify.notifier,
    files: { store: notes, blobsDir, hostName: config.hostName },
    starterOf: (ask) =>
      ask.session && chatsRef?.has(ask.session)
        ? chatStarter({ startedBy: chatsRef.startedBy(ask.session) })
        : null,
    answerUrl: `http://${config.host}:${config.port}`,
    snoozes: store,
    onAnswered: (ask, user) => {
      const resolveProject = async () => {
        let projectId: string | null = null
        if (ask.session) {
          const link = store.getLink(ask.session)
          const pane = link ? store.getPane(link.pane_id) : null
          projectId = pane?.project_id ?? null
          if (!projectId) {
            const session = await tether.getSession(ask.session).catch(() => null)
            projectId = session?.projectId ?? null
          }
        }
        if (!projectId && ask.requester && registry.get(ask.requester)) {
          projectId = ask.requester
        }
        if (projectId) {
          timeRecorder.record({
            projectId,
            userEmail: user?.email ?? null,
            kind: 'ask_answered',
            sessionId: ask.session,
            ref: ask.id,
          })
        }
      }
      void resolveProject()
    },
  })
  let chatsRef: ChatSessions | undefined
  const previews = new PreviewJobs(blobsDir, execRunner)
  const adapters = new Map<string, OwnerAdapter>([['notes', new NotesOwner(notes)]])
  if (config.portfolio.url) {
    const portfolio = { url: config.portfolio.url, tokenFile: config.portfolio.tokenFile }
    adapters.set('portfolio-ai', new PortfolioAiOwner(portfolio))
    adapters.set('vehicles', new VehiclesOwner(portfolio))
  }
  const router = new CaptureRouter({
    store: notes,
    blobsDir,
    table: loadCaptureTypes(config.captureTypesFile),
    adapters,
    ownerUrls: {
      'portfolio-ai':
        config.portfolio.appUrl && `${config.portfolio.appUrl.replace(/\/+$/, '')}/capture`,
      vehicles:
        config.portfolio.appUrl && `${config.portfolio.appUrl.replace(/\/+$/, '')}/vehicles`,
    },
    publicHost: config.publicHost,
    notices: notify.notifier,
  })
  const reader = new ExtractWorker({
    router,
    store: notes,
    blobsDir,
    previews,
    concurrency: config.vision.concurrency,
    extract: (request) => extract(request, config.vision, realRunners),
  })
  const agentDb = openAgentDb(agentDbPath(config.dataDir))
  const chats = new ChatSessions(agentDb, {
    dataDir: config.dataDir,
    push: tetherPush(process.env, (line) => console.warn('[aico-agent]', line)),
    attachments: (ids) =>
      readChatAttachments(ids, { store: notes, blobsDir, limits: config.captures }),
  })
  chatsRef = chats
  setChatActivityHook(chats, ({ cwd, userEmail, sessionId, submitted }) => {
    const projectId = timeRecorder.projectIdForPath(cwd)
    if (projectId || submitted !== undefined) {
      timeRecorder.record({ projectId, userEmail, kind: 'chat_send', sessionId, submitted })
    }
  })
  const background = new Background({
    tether,
    store,
    asks,
    ownerTether: config.ownerTether,
    uploads: config.uploads,
    maintenance: config.maintenance,
    forward: (event) => {
      terminals.event(event)
      if (event.type === 'session.ended' && typeof event.data.id === 'string')
        for (const manager of [coordination, loginActions, team])
          manager.end(event.data.id, typeof event.data.host === 'string' ? event.data.host : null)
      if (event.type === 'peer.resync') void sessionControl.refreshMachines()
      if (event.type === 'peer.resync' || event.type === 'gap')
        void team
          .reconcileWork()
          .catch(() => console.warn('[aico-web] Could not reconcile Team work'))
      if (config.ownerTether && event.type === 'session.ended' && !event.data.host) {
        void wakeQueuedCollabInstall().catch(() =>
          console.warn('[aico-web] Could not wake the scheduled Aico install'),
        )
      }
      if (
        event.type === 'session.created' ||
        event.type === 'session.updated' ||
        event.type === 'peer.resync'
      )
        void thermal
          .tick()
          .catch((error: unknown) =>
            console.warn('[aico-web] thermal session delivery failed:', error),
          )
    },
    askChanged: async (data) => {
      const ask = validateAsk((data as { ask?: unknown })?.ask)
      if (ask && asks.isPersonal(ask) && !asks.routed(ask)) await notify.askChanged(data)
      if (ask?.session && !asks.routed(ask)) await chats.question(ask.session, ask.state === 'open')
      chats.changed()
    },
    tick: async () => {
      if (config.ownerTether)
        void providerUpdates
          .refreshIfDue()
          .catch(() => console.warn('[aico-web] Provider catalog check failed'))
      if (config.ownerTether && !standby) await phones.reconcileApprovals()
      await Promise.all([
        router.tick(),
        thermal.tick(),
        sessionControl.refreshMachines(),
        coordination.tick(),
        loginActions.tick(),
      ])
      if (config.ownerTether && !standby)
        await Promise.all([runDueMilestones(), syncFeedbackNotices()]).catch(() =>
          console.warn('[aico-web] Could not prepare project milestone reminders'),
        )
      if (config.ownerTether) {
        const owner = users.list().find((user) => user.role === 'owner')?.email ?? 'owner@local'
        for (const [project, settings] of store.allProjectSettings()) {
          if (settings.billing_enabled) {
            await collectWorkNotes(store, tether, registry, project, owner).catch(() =>
              console.warn('[aico-web] Incomplete billing work journal for', project),
            )
            await monthly?.(project, owner).catch(() =>
              console.warn('[aico-web] Could not update the project billing summary', project),
            )
          }
        }
      }
    },
  })
  const api = buildApi({
    needsYou,
    sessionViewers: (user, sessions) => team.sessionViewers(user, sessions),
    statusProjects: (user) => [...projectRecords.statusAccess(user).keys()],
    users: () => users,
    sessionControl,
    machine,
    publicHost: config.publicHost,
    tether,
    store,
    uploads: config.uploads,
    fileShortcuts: config.fileShortcuts,
    shows,
    asks,
    chats,
    localHostName: config.hostName,
    captures: {
      store: notes,
      blobsDir,
      limits: config.captures,
      asks,
      previews,
      reader,
      router,
    },
  })
  const standby = primaryUrl(process.env, 0) !== null
  const RELEASE_SNAPSHOT_TTL_MS = 15_000
  let cachedReleaseSnapshot: { at: number; value: PeerReleaseSnapshot; toolkit: boolean } | null =
    null
  const readReleaseSnapshot = (): PeerReleaseSnapshot => {
    const nowMs = Date.now()
    if (cachedReleaseSnapshot && nowMs - cachedReleaseSnapshot.at < RELEASE_SNAPSHOT_TTL_MS) {
      return cachedReleaseSnapshot.value
    }
    const status = collabReleaseStatus(undefined, {
      hostName: config.hostName,
      standby,
      dataDir: config.dataDir,
    })
    const value = toPeerReleaseSnapshot(status)
    cachedReleaseSnapshot = { at: nowMs, value, toolkit: !!status.team?.toolkitHash }
    return value
  }
  const guestClient = createGuestTeamClient(config, standby)
  const agentOptions = {
    guest: guestClient,
    users: () => users,
    host: config.hostName,
    store,
    tether,
  }
  const coordination = registerAgentCoordination(api, {
    ...agentOptions,
    // Keep separate from both the SQLite snapshot and the Aico backup tree.
    storageDir: coordinationDir(config.dataDir),
    maxResponseBytes: config.uploads.maxBytes,
    mailboxDir: join(
      process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`,
      'aico',
      'coordination',
    ),
  })
  const loginActions = registerLoginActions(api, agentOptions)
  const sync = startSync({
    guestTeam: (peer, role, input) => {
      if (input && typeof input === 'object' && 'op' in input && input.op === 'coordinate')
        return coordination.remote(peer, input as Record<string, unknown>)
      if (
        (role === 'collaborator' || role === 'worker') &&
        input &&
        typeof input === 'object' &&
        'op' in input &&
        input.op === 'login-action'
      )
        return loginActions.remote(peer, input as Record<string, unknown>)
      return team.guestTeam(peer, role, input)
    },
    team: (...args) => team.presence(...args),
    config,
    store,
    notes,
    blobsDir,
    notify: notify.syncHandle(),
    standby,
    releaseSnapshot: readReleaseSnapshot,
  })
  const syncStarted = Date.now()
  notify.holding = () =>
    holdingFor({
      hostName: config.hostName,
      standby,
      peers: () => sync.loop.status(),
      aliveMs: config.sync.intervalMs * NOTICE_PEER_ALIVE_PASSES,
      settleMs: NOTICE_FIRST_SYNC_MS,
      startedAt: syncStarted,
    })
  registerContextRoutes(api, {
    dataDir: config.dataDir,
    machine,
    publicHost: config.publicHost,
    tether,
    status,
    notifier: notify.notifier,
  })
  registerDigestRoutes(api, {
    dataDir: config.dataDir,
    publicHost: config.publicHost,
    tether,
    asks,
    status,
    notify: notify.store,
    notifier: notify.notifier,
  })
  registerReminderRoutes(api, {
    store: notes,
    billing: store,
    publicHost: config.publicHost,
    notifier: notify.notifier,
    snoozes: store,
    asks,
  })
  registerSnoozeRoutes(api, {
    store,
    asks,
    notify: notify.store,
  })
  registerMemoryRoutes(api, { dataDir: config.dataDir })
  registerSyncRoutes(api, sync.loop)
  const runs = new StatusRuns()
  registerStatusRoutes(api, status, {
    changed: {
      rowsWritten(rows) {
        notify.rowsWritten(rows)
        thermal.rowsWritten(rows)
        reportSiteChanges(rows, status, store, notify, builtins)
      },
      rowRemoved(id) {
        notify.rowRemoved(id)
      },
    },
    machine,
    running: () => runs.ids(),
  })
  registerStatusActions(api, { status, machine, tether, runs })
  const proxmox = proxmoxFrom(process.env)
    ? pveRequest(process.env, { timeoutMs: config.projects.pveTimeoutMs })
    : null
  registerProjectSetupRoutes(api, registry, tether, config.projects.root)
  const places = new Places({
    declared: () => registry.list().flatMap((project) => project.runtime),
    guests: proxmox
      ? {
          list: () => listGuests(proxmox),
          act: (guest, action) => guestAction(proxmox, guest, action),
          task: (guest, task) => guestTask(proxmox, guest, task),
          setOnboot: (guest, on) => setGuestOnboot(proxmox, guest, on),
        }
      : null,
    status,
    machine,
    pollMs: config.projects.pollMs,
    busyMs: config.projects.busyMs,
  })
  const projectRecords = registerProjectRecords(api, {
    dataDir: config.dataDir,
    hostName: config.hostName,
    users: () => users,
    registry,
    store,
  })
  const projects = new ProjectsService({
    plan: projectRecords,
    registry,
    status,
    tether,
    asks,
    places,
    store,
    users: () => users,
    hostName: config.hostName,
    activityMs: config.projects.activityMs,
  })
  registerProjectRoutes(api, projects)
  registerProjectWorkflows(api, { registry, store, users: () => users })
  const runDueMilestones = registerMilestones(api, {
    registry,
    store,
    publicHost: config.publicHost,
    asks: milestoneReminders(tetherAsks(tether), notify.notifier, config.publicHost),
    review: async (id, phase) => {
      const project = registry.get(id)
      if (!project) throw new Error('Project unavailable')
      const { days } = await projects.timeline(id, undefined)
      return reviewMilestone(phase, project, days, projectMilestones(store, id))
    },
  })
  registerPreviewRoutes(api, {
    projectTemplate: (id) => registry.get(id)?.preview_hostname_template,
    store,
    host: config.hostName,
    defaultDomain: baseDomainFromHost(config.publicHost),
    caddyFile: process.env.AICO_PREVIEWS_CADDY_FILE?.trim() || null,
    agentBrowserUrl: resolvePersonalAgentBrowserUrl(process.env, {
      hostName: config.hostName,
      publicHost: config.publicHost,
      browserProjectRoot: registry.get('browser-automation')?.root_path ?? null,
    }),
  })
  registerSetupAssist(api, {
    registry,
    store,
    users: () => users,
    config: join(dirname(config.usersFile), 'setup-assist.json'),
    wake: (...args) => wakeSetupSupport(tether, users, ...args),
  })
  const team = registerProjectTeam(api, {
    ownerLaunch: !!config.ownerTether && !standby,
    reviewRecovery: (project, request, recheck, target) =>
      reviewRecovery(project, request, recheck, status.read().rows, runs.ids(), target),
    guestClient,
    teamPeerRole: config.ownerTether && !standby ? (peer) => liveTeamRole(config, peer) : undefined,
    records: projectRecords,
    registry,
    store,
    tether,
    agentTether: tether,
    sessionControl,
    users: () => users,
    dataDir: config.dataDir,
    maxBytes: config.uploads.maxBytes,
    hostName: config.hostName,
    publicHost: config.publicHost,
    notifier: notify.notifier,
    teamPeers: sync.teamPeers,
    reports: new MachineReports({
      home: homedir(),
      dataDir: config.dataDir,
      hostName: config.hostName,
      store,
      now: Date.now,
      release: () => ({
        snapshot: readReleaseSnapshot(),
        toolkit: cachedReleaseSnapshot?.toolkit ?? false,
      }),
    }),
  })
  const collabStateSync = new CollabStateSync({
    reservedRepo: projectRecords.reservedRepo,
    dataDir: config.dataDir,
    hostName: config.hostName,
    store,
  })
  registerChangeRoutes(api, {
    registry,
    store,
    host: config.hostName,
    tether,
    collabStateSync,
    peersEnv: process.env.AICO_CHANGES_PEERS,
    onActivity: (event) => {
      timeRecorder.record(event)
    },
  })
  const mail = registerMail(api, config.publicHost)
  const syncFeedbackNotices = registerTimelineShare(api, {
    registry,
    store,
    mail,
    users: () => users,
    publicHost: config.publicHost,
    asks: tetherAsks(tether),
  })
  registerTimeApi(api, {
    standby,
    asks: tetherAsks(tether),
    publicHost: config.publicHost,
    mail,
    schedule: (run) => {
      if (!standby) monthly = run
    },
    reminder: (id, key, body) =>
      notify.notifier.receive(
        reminderNotice(config.publicHost, '/projects?id=' + encodeURIComponent(id) + '&tab=time', {
          key,
          title: 'Project billing',
          body,
        }),
        'local',
      ),
    store,
    registry,
    hostName: config.hostName,
    tether,
    users: () => users,
    collabStateSync,
    recorder: timeRecorder,
  })
  const machines = new MachinesService(places, registry, tether)
  notify.hubFleet = () => hubMachines(machines.guests().items, status)
  const fleetUnits = registerMachineRoutes(api, machines)
  const units = new ServiceUnits(
    machine,
    fleetUnits,
    config.projects.pveTimeoutMs,
    config.projects.pollMs,
  )
  registerServiceRoutes(api, { here: machine, registry, machines, status, units })
  registerAwayRoutes(api, {
    status,
    guestMachines: async () => (await machines.guestsNow()).items.map((guest) => guest.machine),
  })
  places.start(() => units.poll(machines.guests(), registry.list()))
  registerGrantRoutes(api, undefined, coordination, loginActions)
  const canaryFolder = join(config.dataDir, 'canary')
  const canaryEvents = new CanaryEvents(canaryFolder)
  const canaryPoller = new CanaryPoller(canaryFolder, notify.notifier, canaryEvents)
  registerCanaryRoutes(api, notify.notifier, canaryFolder, canaryEvents, canaryPoller)
  registerBackupRoutes(api)
  registerRoutineRoutes(api)
  const providerUpdates = registerProviderUpdateRoutes(api, {
    refreshAuth: config.ownerTether ? () => refreshModelAuth(agentDb) : undefined,
    tether,
    dataDir: config.dataDir,
    localHostName: config.hostName,
  })
  registerUsageRoutes(api, {
    dataDir: config.dataDir,
    projects: () => registry.list().map((project) => ({ id: project.id, name: project.name })),
  })
  const teamReaders = (user?: RequestUser) => projectRecords.canManageReaders(recoveryProject, user)
  registerCloudflareReaders(api, {
    teamReaders,
    publicHost: config.publicHost,
    project: (id) => registry.get(id),
  })
  registerRecoveryLogins(api, {
    teamReaders,
    publicHost: config.publicHost,
    users,
    project: (id) => registry.get(id),
  })
  registerLoginRoutes(api, process.env, tether, config.dataDir)
  registerMockupRoutes(api, {
    sessionUser: team.sessionUser,
    dataDir: config.dataDir,
    tether,
    publicHost: config.publicHost,
    host: config.hostName,
    peersEnv: process.env.AICO_MOCKUPS_PEERS ?? process.env.AICO_CHANGES_PEERS,
  })
  registerSharedPageRoutes(api, { shares: () => shows.list('here') })
  // The tray alert rule: checked on every write of rows. aico-web's own heartbeat writes every
  // few minutes, so a backup or machine row that goes late is seen then too. A notice notify
  // refuses throws, and the batch is offered again on the next pass.
  status.onAlert((batch) => {
    // Site checks, the model reporter and the thermal guard publish their own keyed notices.
    const changes = batch.changes.filter(
      ({ row }) => !row.guard && !row.id.startsWith(MODEL_REPAIR_PREFIX) && !siteId(row),
    )
    if (!changes.length) return
    notify.notifier.receive(
      statusNotice({ ...batch, changes }, config.publicHost, config.status.alertCooldownS),
      'local',
    )
  })
  // Major Status rows reach the phone once they stay bad past their window.
  // Per-site alerts are opt-in and handled when the checker posts a result.
  status.onSustained(config.status.major, ({ stayed, recovered, ended }) => {
    for (const item of stayed)
      notify.notifier.receive(sustainedNotice(item, config.publicHost), 'local')
    // The store retires the key only after the notifier accepts the change.
    if (recovered.length || ended.length)
      return Promise.all([
        ...recovered.map((id) =>
          notify.notifier.resolve('aico', sustainedKey(id), 'Back to normal.'),
        ),
        ...ended.map((id) =>
          notify.notifier.resolve('aico', sustainedKey(id), 'This alert is no longer current.'),
        ),
      ])
  })
  registerTrayRoutes(api, {
    status,
    notify: notify.store,
    asks,
    publicHost: config.publicHost,
    choices: noticeChoices,
  })
  const monitors = new Monitors(store, notify, undefined, Date.now, builtins)
  registerNotificationRoutes(api, {
    notify: notify.store,
    choices: store,
    sites: () => store.monitorSettings(),
  })
  const app = new AppApi({
    pairing: config.pairing,
    monitoring: store,
    monitors,
    syncNotices: () => sync.loop.run(),
    phoneLocalOff: () => phoneLocalOff(store),
    phones,
    status,
    notify: notify.store,
    asks,
    machine,
    publicHost: config.publicHost,
    dataDir: config.dataDir,
  })
  asks.onChange = () => {
    chats.changed()
    app.changed()
  }
  notify.register(api, () => app.changed())
  app.register(api)
  registerMonitorRoutes(api, monitors, () => app.changed())
  registerStatusAssets(api, {
    machine,
    dataDir: config.dataDir,
    status,
    monitors,
    tether,
    running: () => runs.ids(),
    access: projectRecords.statusAccess,
    projectHosts: projectRecords.projectHosts,
    inventory: (rows) => {
      const projects = registry.list()
      return discoverInventory(rows, {
        machine,
        projects: () => projects,
        guests: () => machines.guests(rows, projects),
        running: () => runs.ids(),
      })
    },
  })
  registerExportRoutes(api, config, sync.loop)
  const execFileAsync = promisify(execFile)
  let cachedIdentity: HubFleetIdentity | null = null
  const readHubIdentity = async (): Promise<HubFleetIdentity | null> => {
    if (cachedIdentity) return cachedIdentity
    try {
      const tetherBin = process.env.TETHER_BIN || 'tether'
      const { stdout } = await execFileAsync(tetherBin, ['fleet', 'identity', 'full'], {
        timeout: 4000,
      })
      const parsed = JSON.parse(stdout.trim()) as HubFleetIdentity
      if (parsed.publicKey) cachedIdentity = parsed
      return cachedIdentity
    } catch {
      return null
    }
  }
  const maintenanceExchange = registerCollabRoutes(api, {
    readGuestTools: async () =>
      (await listTools(tether, new URLSearchParams({ availability: '1' }))).items.flatMap((t) =>
        typeof t.slug === 'string' && t.launchable === true && t.enabled !== false ? [t.slug] : [],
      ),
    store,
    users,
    usersFile: config.usersFile,
    registry,
    hostName: config.hostName,
    publicHost: config.publicHost,
    accessTeamDomain: config.access?.teamDomain ?? null,
    accessAudiences: config.access?.audiences,
    sessionControl,
    onSessionControlChanged: (email, id) => terminals.disconnectUser(email, id),
    onMachineSharingChanged: (email, host, project) =>
      terminals.disconnectMachine(email, host, project),
    cloudflare: createCollabCloudflareClient(loadCollabCloudflareConfig(process.env)),
    dataDir: config.dataDir,
    standby,
    hostsFile: config.sync.hostsFile,
    tether,
    syncLoop: sync.loop,
    addReports: team.addReports,
    collabStateSync,
    readHubIdentity,
    onReleaseChanged: () => {
      cachedReleaseSnapshot = null
    },
    onUserChanged: (email) => terminals.disconnectUser(email),
  })
  const server = createWebServer(
    config,
    api,
    terminals,
    createStaticSite(config.staticDir, {
      // The deploy's link to the frontend build it serves (scripts/systemd/aico-web.service).
      served: process.env.AICO_WEB_FRONTEND?.trim() || null,
    }),
    undefined,
    users,
    maintenanceExchange,
  )

  const serviceApps = config.serviceApps.listen
    ? createServiceAppsServer({
        status,
        notify,
        tether,
        primary: primaryUrl(process.env, config.serviceApps.listen.port),
      })
    : null
  if (serviceApps && config.serviceApps.listen) {
    const { host, port } = config.serviceApps.listen
    serviceApps.on('error', (error) =>
      console.error('[aico-web] app LAN listener failed:', error.message),
    )
    serviceApps.listen(port, host, () =>
      console.log(`[aico-web] app LAN listener on ${host}:${port}`),
    )
  }

  background.start()
  projectRecords.start()
  team.start()
  collabStateSync.start()
  const canaryListen = process.env.AICO_CANARY_LISTEN
  const canaryPrimary = canaryListen
    ? primaryUrl(process.env, canaryListen.split(':')[1] as string)
    : null
  const canary = canaryListen
    ? createCanaryServer(notify.notifier, canaryFolder, canaryEvents, canaryPrimary)
    : null
  if (canary && canaryListen) {
    const [host, port] = canaryListen.split(':')
    canary.on('error', () => console.error('[aico-web] canary listener unavailable'))
    canary.listen(Number(port), host)
  }
  notify.start(() => readModelHealth(agentDb))
  canaryPoller.start(
    Number(process.env.AICO_CANARY_POLL_SECONDS) || undefined,
    canaryPrimary ? () => primaryAnswers(canaryPrimary) : undefined,
  )
  reader.start()
  let selfRows: ReturnType<typeof startSelfRows> | null = null
  server.listen(config.port, config.host, () => {
    console.log(`[aico-web] listening on http://${config.host}:${config.port}`)
    selfRows = startSelfRows({
      status,
      hostName: machine,
      address: `${config.host}:${config.port}`,
      heartbeatMs: config.status.heartbeatMs,
    })
  })

  let stopping = false
  function shutdown(signal: string): void {
    if (stopping) return
    stopping = true
    console.log(`[aico-web] ${signal}: stopping`)
    void chats.shutdown()
    ;(selfRows as ReturnType<typeof startSelfRows> | null)?.stop(signal)
    canaryPoller.stop()
    canary?.close()
    canary?.closeAllConnections()
    serviceApps?.close()
    serviceApps?.closeAllConnections()
    background.stop()
    team.stop()
    projectRecords.stop()
    collabStateSync.stop()
    places.stop()
    sessionControl.stop()
    registry.db.close()
    reader.stop()
    terminals.stop()
    app.stop()
    notify.stop()
    sync.stop()
    const notices = Promise.all([coordination.shutdown(), loginActions.shutdown()])
    server.close(async () => {
      await notices
      store.close()
      notes.close()
      status.close()
      process.exit(0)
    })
    server.closeAllConnections()
    setTimeout(() => process.exit(0), 5_000).unref()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

const [command, ...args] = process.argv.slice(2)
if (command !== undefined && CLI_COMMANDS.includes(command)) {
  runCli(command, args).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.error(error)
      process.exitCode = 1
    },
  )
} else if (command !== undefined) {
  console.error(`aico-web: unknown command '${command}' (commands: ${CLI_COMMANDS.join(', ')})`)
  process.exitCode = 2
} else {
  serve()
}
