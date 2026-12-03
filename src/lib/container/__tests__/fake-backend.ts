// In-memory ContainerBackend for lifecycle and port-forwarding tests. Records every call;
// exec results are programmed by the joined command.
import { PassThrough } from 'stream';
import { BackendEvent, ContainerBackend, ContainerInfo, ContainerSpec, EngineInfo, ExecIO, ExecOutputLimitError, ExecTimeoutError, ImageInfo, Labels, LogOptions, TtyExecOptions, TtySession } from '../backend';

export const FAKE_STARTED_AT = '2026-01-01T00:00:00.000000000Z';
/** Old enough that nothing is inside prune's orphan grace period */
export const OLD_CREATED_AT = '2020-01-01T00:00:00Z';

export type ExecResult = { exitCode: number; stdout: string };

export class FakeBackend implements ContainerBackend {
  readonly features = { localPorts: true, editorAttach: false, dockerInDocker: ['sysbox', 'privileged'] as Array<'sysbox' | 'privileged'> };
  /** What info() returns */
  infoResult: EngineInfo = { serverVersion: 'fake', runtimes: ['runc'], operatingSystem: 'Fake Linux' };
  /** What contextName() returns */
  context = 'default';
  calls: Array<{ method: string; args: unknown[] }> = [];
  /** Keyed by cmd.join(' '); unlisted commands exit 0 with no output. */
  execResults = new Map<string, ExecResult>();
  /** Keyed by cmd.join(' '): the exec rejects with this error (e.g. a helper that exited). */
  execErrors = new Map<string, Error>();
  /** Commands that reject with ExecTimeoutError when run with a timeoutMs; '__hang__' matches every command. */
  hangOn = new Set<string>();
  /** Method name that throws. */
  failOn?: string;
  existing: ContainerInfo[] = [];
  /** Tags that exist without being committed snapshots; buildImage adds to it. */
  existingImages = new Set<string>();
  /** Committed (blueprint) images; commitContainer appends. */
  images: ImageInfo[] = [];
  /** Volumes that exist; createVolume adds to it. */
  volumes = new Set<string>();
  /** Labels of volumes, by name (createVolume records them); unlisted volumes have none. */
  volumeLabels = new Map<string, Labels>();
  /** Networks that exist, with their labels; createNetwork adds to it. */
  networks = new Map<string, Labels>();
  /** composeConfig results keyed by the compose text; unlisted texts give an empty project. */
  composeConfigs = new Map<string, unknown>();
  /** containerState results by id; unlisted ids are 'running'. */
  states = new Map<string, ContainerInfo['state'] | null>();
  /** containerRun's startedAt by id; unlisted ids started at FAKE_STARTED_AT. */
  startedAt = new Map<string, string>();
  /** Creation times of volumes and networks by name; unlisted ones were created at OLD_CREATED_AT. */
  createdAt = new Map<string, string>();
  /** Pipe io.stdin to io.stdout uppercased. */
  echoUpper = false;
  /** stdin contents captured per exec call, in call order (undefined when no stream was given). */
  stdinData: Array<string | undefined> = [];
  /** Per exec call with a stdin stream, in call order: whether that stream has ended. */
  stdinEnded: boolean[] = [];
  /** Runs an exec itself when it returns a promise (streaming tests); undefined falls through to the programmed results. */
  execHandler?: (id: string, cmd: string[], io: ExecIO) => Promise<ExecResult> | undefined;
  private nextId = 1;
  private nextImageId = 1;

  private record(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
    if (this.failOn === method) throw new Error(`${method} failed`);
  }

  methods(): string[] {
    return this.calls.map(c => c.method);
  }

  callsOf(method: string): unknown[][] {
    return this.calls.filter(c => c.method === method).map(c => c.args);
  }

  async info(): Promise<EngineInfo> {
    this.record('info', []);
    return this.infoResult;
  }

  async contextName(): Promise<string> {
    this.record('contextName', []);
    return this.context;
  }

  async imageExists(tag: string): Promise<boolean> {
    this.record('imageExists', [tag]);
    return this.existingImages.has(tag) || this.images.some(i => i.tag === tag);
  }

  async buildImage(tag: string, _context: NodeJS.ReadableStream, opts?: unknown): Promise<void> {
    this.record('buildImage', [tag, opts]);
    this.existingImages.add(tag);
  }

  async commitContainer(id: string, tag: string, labels: Labels, changes?: string[]): Promise<void> {
    this.record('commitContainer', [id, tag, labels, changes]);
    this.images.push({ tag, id: `img-${this.nextImageId++}`, createdAt: new Date().toISOString(), labels, size: 0 });
  }

  async listImages(filter: Labels, opts?: { references?: string[] }): Promise<ImageInfo[]> {
    this.record('listImages', opts ? [filter, opts] : [filter]);
    return this.images.filter(i =>
      Object.keys(filter).every(k => i.labels[k] === filter[k]) &&
      (!opts?.references || opts.references.includes(i.tag.slice(0, i.tag.lastIndexOf(':')))));
  }

  async removeImage(tag: string): Promise<void> {
    this.record('removeImage', [tag]);
    this.images = this.images.filter(i => i.tag !== tag);
    this.existingImages.delete(tag);
  }

  async createNetwork(name: string, labels: Labels): Promise<void> {
    this.record('createNetwork', [name, labels]);
    this.networks.set(name, labels);
  }

  /** network -> container -> aliases, from connectNetwork */
  connections = new Map<string, Map<string, string[]>>();

  async connectNetwork(network: string, container: string, aliases: string[]): Promise<boolean> {
    this.record('connectNetwork', [network, container, aliases]);
    if (!this.connections.has(network)) this.connections.set(network, new Map());
    if (this.connections.get(network)!.has(container)) return false;
    this.connections.get(network)!.set(container, aliases);
    return true;
  }

  async disconnectNetwork(network: string, container: string): Promise<void> {
    this.record('disconnectNetwork', [network, container]);
    this.connections.get(network)?.delete(container);
  }

  async createVolume(name: string, labels: Labels): Promise<void> {
    this.record('createVolume', [name, labels]);
    this.volumes.add(name);
    this.volumeLabels.set(name, labels);
  }

  async volumeExists(name: string): Promise<boolean> {
    this.record('volumeExists', [name]);
    return this.volumes.has(name);
  }

  async listVolumes(filter: Labels): Promise<Array<{ name: string; labels: Labels }>> {
    this.record('listVolumes', [filter]);
    return [...this.volumes]
      .map(name => ({ name, labels: this.volumeLabels.get(name) ?? {}, createdAt: this.createdAt.get(name) ?? OLD_CREATED_AT }))
      .filter(v => Object.keys(filter).every(k => v.labels[k] === filter[k]));
  }

  async listNetworks(filter: Labels): Promise<Array<{ name: string; labels: Labels }>> {
    this.record('listNetworks', [filter]);
    return [...this.networks]
      .map(([name, labels]) => ({ name, labels, createdAt: this.createdAt.get(name) ?? OLD_CREATED_AT }))
      .filter(v => Object.keys(filter).every(k => v.labels[k] === filter[k]));
  }

  async run(spec: ContainerSpec): Promise<string> {
    this.record('run', [spec]);
    return `id-${this.nextId++}`;
  }

  async list(filter: Labels): Promise<ContainerInfo[]> {
    this.record('list', [filter]);
    return this.existing.filter(c => Object.keys(filter).every(k => c.labels[k] === filter[k]));
  }

  async inspectLabels(name: string): Promise<Labels | null> {
    this.record('inspectLabels', [name]);
    return this.existing.find(c => c.name === name)?.labels ?? null;
  }

  async containerState(id: string): Promise<ContainerInfo['state'] | null> {
    this.record('containerState', [id]);
    return this.states.has(id) ? this.states.get(id)! : 'running';
  }

  async containerRun(id: string): Promise<{ state: ContainerInfo['state']; startedAt: string } | null> {
    this.record('containerRun', [id]);
    const state = this.states.has(id) ? this.states.get(id)! : 'running';
    return state === null ? null : { state, startedAt: this.startedAt.get(id) ?? FAKE_STARTED_AT };
  }

  async exec(id: string, cmd: string[], io: ExecIO = {}): Promise<ExecResult> {
    this.record('exec', [id, cmd, io]);
    const handled = this.execHandler?.(id, cmd, io);
    if (handled) return handled.then(r => this.capStdout(r, io));
    const key = cmd.join(' ');
    const stdin = typeof io.stdin === 'object' ? io.stdin : undefined;
    let input: string | undefined;
    if (stdin) {
      const index = this.stdinEnded.push(false) - 1;
      input = await readAll(stdin);
      this.stdinEnded[index] = true;
    }
    this.stdinData.push(input);
    if (io.timeoutMs !== undefined && (this.hangOn.has(key) || this.hangOn.has('__hang__'))) {
      throw new ExecTimeoutError(`docker exec timed out after ${io.timeoutMs} ms`);
    }
    if (io.signal?.aborted) throw new Error('exec aborted');
    const error = this.execErrors.get(key);
    if (error) throw error;
    if (this.echoUpper && input !== undefined && io.stdout && io.stdout !== 'inherit') {
      io.stdout.write(input.toUpperCase());
    }
    return this.capStdout(this.execResults.get(key) ?? { exitCode: 0, stdout: '' }, io);
  }

  /** ExecIO.maxStdout as the real backends apply it */
  private capStdout(result: ExecResult, io: ExecIO): ExecResult {
    if (io.maxStdout !== undefined && Buffer.byteLength(result.stdout) > io.maxStdout) throw new ExecOutputLimitError(io.maxStdout);
    return result;
  }

  /** TTY sessions opened through execTty, in order: what they were asked, what they got, how they ended */
  ttySessions: Array<{ id: string; cmd: string[]; opts: TtyExecOptions; input: Buffer[]; resizes: Array<{ cols: number; rows: number }>; closed: boolean; stdinEnded: boolean }> = [];
  /** The exit code a TTY session reports when its stdin ends (or endTty() is called) */
  ttyExitCode = 0;
  /** Ends every open TTY session with `code` (as if the process exited) */
  endTty: (code?: number) => void = () => {};

  async execTty(id: string, cmd: string[], opts: TtyExecOptions): Promise<TtySession> {
    this.record('execTty', [id, cmd, opts]);
    const record = { id, cmd, opts, input: [] as Buffer[], resizes: [] as Array<{ cols: number; rows: number }>, closed: false, stdinEnded: false };
    this.ttySessions.push(record);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let done!: (code: number) => void;
    const exit = new Promise<number>(resolve => (done = resolve));
    const end = (code: number) => {
      stdout.end();
      done(code);
    };
    // The fake pty echoes its input uppercased, like a shell with echo on would show it
    stdin.on('data', (d: Buffer) => {
      record.input.push(d);
      stdout.write(d.toString('latin1').toUpperCase());
    });
    stdin.on('end', () => {
      record.stdinEnded = true;
      end(this.ttyExitCode);
    });
    const previous = this.endTty;
    this.endTty = (code = this.ttyExitCode) => {
      previous(code);
      end(code);
    };
    stdout.write(`$ ${cmd.join(' ')}\r\n`);
    return {
      stdin,
      stdout,
      resize: async (cols, rows) => {
        record.resizes.push({ cols, rows });
      },
      wait: () => exit,
      close: () => {
        record.closed = true;
        end(129);
      },
    };
  }

  async copyIn(id: string, dir: string, _tar: NodeJS.ReadableStream): Promise<void> {
    this.record('copyIn', [id, dir]);
  }

  async start(id: string): Promise<void> {
    this.record('start', [id]);
  }

  async stop(id: string): Promise<void> {
    this.record('stop', [id]);
  }

  async remove(ids: { containers?: string[]; volumes?: string[]; networks?: string[] }): Promise<void> {
    this.record('remove', [ids]);
  }

  async composeConfig(yamlText: string): Promise<any> {
    this.record('composeConfig', [yamlText]);
    const result = this.composeConfigs.get(yamlText);
    if (result instanceof Error) throw result;
    return result ?? { services: {} };
  }

  /** What logs() hands to `onLine`, when given */
  logLines: Array<['stdout' | 'stderr', string]> = [];

  async logs(id: string, opts?: LogOptions): Promise<void> {
    this.record('logs', [id, opts]);
    if (opts?.onLine) for (const [stream, line] of this.logLines) opts.onLine(stream, line);
  }

  private subscribers = new Set<(e: BackendEvent) => void>();

  /** Resolves when the signal aborts; emitEvent() delivers to it until then. */
  async events(filter: Labels, onEvent: (e: BackendEvent) => void, signal: AbortSignal): Promise<void> {
    this.record('events', [filter]);
    if (signal.aborted) return;
    this.subscribers.add(onEvent);
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    this.subscribers.delete(onEvent);
  }

  emitEvent(e: BackendEvent): void {
    for (const onEvent of this.subscribers) onEvent(e);
  }
}

// Like LocalDockerBackend, which pipes stdin into `docker exec`: attaches no 'error' listener and
// finishes only on 'end', so a stream that is destroyed without ending leaves the exec running.
function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    stream.on('data', (d: Buffer | string) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
  });
}
