import type { BridgeStatus, ClientMessage, ConfigCatalog, DetectedAdapter, DirListing, DirListingRequest, ProjectImportResult, ProjectKind, ServerMessage, VscodeGeneratePayload, VscodeSetupPayload } from '../../shared/protocol';

type Listener = (payload: unknown) => void;

interface PendingRequest {
  resolve: (message: ServerMessage) => void;
  reject: (error: Error) => void;
  timer: number;
}

export class OpenOcdBridge {
  private ws?: WebSocket;
  private nextId = 1;
  private pending = new Map<string, PendingRequest>();
  private listeners = new Map<string, Set<Listener>>();
  private url = '';

  on(event: string, listener: Listener): () => void {
    const existing = this.listeners.get(event) ?? new Set<Listener>();
    existing.add(listener);
    this.listeners.set(event, existing);
    return () => existing.delete(listener);
  }

  private emit(event: string, payload: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  connect(url: string): Promise<void> {
    if (this.connected && this.url === url) return Promise.resolve();
    this.closeSocket();
    this.url = url;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;
      const timeout = window.setTimeout(() => reject(new Error(`Timed out connecting to ${url}`)), 5000);
      ws.onopen = () => {
        window.clearTimeout(timeout);
        this.emit('wsState', true);
        resolve();
      };
      ws.onerror = () => {
        window.clearTimeout(timeout);
        this.emit('wsState', false);
        reject(new Error(`Could not connect to bridge at ${url}`));
      };
      ws.onclose = () => {
        this.emit('wsState', false);
        for (const [, request] of this.pending) {
          window.clearTimeout(request.timer);
          request.reject(new Error('Bridge connection closed'));
        }
        this.pending.clear();
      };
      ws.onmessage = event => this.handleMessage(event.data as string);
    });
  }

  disconnect(): void {
    this.closeSocket();
  }

  private closeSocket(): void {
    if (!this.ws) return;
    this.ws.onopen = null;
    this.ws.onerror = null;
    this.ws.onclose = null;
    this.ws.onmessage = null;
    this.ws.close();
    this.ws = undefined;
  }

  private handleMessage(raw: string): void {
    let message: ServerMessage;
    try {
      message = JSON.parse(raw) as ServerMessage;
    } catch {
      this.emit('error', 'Received malformed bridge message');
      return;
    }

    if ('id' in message) {
      const request = this.pending.get(message.id);
      if (request) {
        window.clearTimeout(request.timer);
        this.pending.delete(message.id);
        request.resolve(message);
        return;
      }
    }

    switch (message.type) {
      case 'status':
        this.emit('status', message.status);
        break;
      case 'processOutput':
        this.emit('processOutput', { stream: message.stream, data: message.data });
        break;
      case 'serverEvent':
        this.emit('serverEvent', { event: message.event, data: message.data });
        break;
      case 'error':
        this.emit('error', message.message);
        break;
      default:
        break;
    }
  }

  private request<T extends ServerMessage>(message: ClientMessage & { id: string }, timeoutMs: number): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Bridge is not connected'));
    }
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(message.id);
        reject(new Error('Bridge request timed out'));
      }, timeoutMs);
      this.pending.set(message.id, { resolve: resolve as (message: ServerMessage) => void, reject, timer });
      ws.send(JSON.stringify(message));
    });
  }

  private id(): string {
    return `${Date.now()}-${this.nextId++}`;
  }

  async connectTcl(host: string, port: number, timeoutMs = 5000): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('Bridge is not connected');
    const ws = this.ws;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        window.clearTimeout(timer);
        offStatus();
        offError();
      };
      const timer = window.setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out connecting to OpenOCD at ${host}:${port}`));
      }, timeoutMs);
      const offStatus = this.on('status', payload => {
        const status = payload as BridgeStatus;
        if (status.connected && status.host === host && status.port === port) {
          cleanup();
          resolve();
        }
      });
      const offError = this.on('error', payload => {
        cleanup();
        reject(new Error(String(payload)));
      });
      ws.send(JSON.stringify({ type: 'connect', host, port } satisfies ClientMessage));
    });
  }

  async disconnectTcl(): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: 'disconnect' } satisfies ClientMessage));
  }

  async command(command: string, timeoutMs = 10000): Promise<string> {
    const response = await this.request<Extract<ServerMessage, { type: 'response' }>>(
      { type: 'command', id: this.id(), command },
      timeoutMs
    );
    return response.output;
  }

  async scanConfigs(root?: string, timeoutMs = 30000): Promise<ConfigCatalog> {
    const response = await this.request<Extract<ServerMessage, { type: 'configs' }>>(
      { type: 'scanConfigs', id: this.id(), root },
      timeoutMs
    );
    if (!response.catalog) throw new Error(response.error ?? 'Configuration scan failed');
    return response.catalog;
  }

  async scanAdapters(timeoutMs = 15000): Promise<DetectedAdapter[]> {
    const response = await this.request<Extract<ServerMessage, { type: 'adapters' }>>(
      { type: 'scanAdapters', id: this.id() },
      timeoutMs
    );
    if (!response.adapters) throw new Error(response.error ?? 'Adapter scan failed');
    return response.adapters;
  }

  async readFile(path: string, timeoutMs = 10000): Promise<string> {
    const response = await this.request<Extract<ServerMessage, { type: 'file' }>>(
      { type: 'readFile', id: this.id(), path },
      timeoutMs
    );
    if (response.content === undefined) throw new Error(response.error ?? 'File read failed');
    return response.content;
  }

  /** One folder of the machine the bridge runs on, for the Browse buttons beside path fields. */
  async listDir(request: DirListingRequest, timeoutMs = 10000): Promise<DirListing> {
    const response = await this.request<Extract<ServerMessage, { type: 'listing' }>>(
      { type: 'listDir', id: this.id(), request },
      timeoutMs
    );
    if (!response.listing) throw new Error(response.error ?? 'Folder listing failed');
    return response.listing;
  }

  async importProject(kind: ProjectKind, root: string, timeoutMs = 60000): Promise<ProjectImportResult> {
    const response = await this.request<Extract<ServerMessage, { type: 'projectImport' }>>(
      { type: 'importProject', id: this.id(), kind, root },
      timeoutMs
    );
    if (!response.result) throw new Error(response.error ?? 'Project import failed');
    return response.result;
  }

  async generateVscodeSetup(kind: ProjectKind, request: VscodeGeneratePayload, timeoutMs = 60000): Promise<VscodeSetupPayload> {
    const response = await this.request<Extract<ServerMessage, { type: 'vscodeSetup' }>>(
      { type: 'generateVscode', id: this.id(), kind, request },
      timeoutMs
    );
    if (!response.report) throw new Error(response.error ?? 'VS Code setup generation failed');
    return response.report;
  }

  launch(executable: string, args: string[], cwd?: string, restart = false): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('Bridge is not connected');
    this.ws.send(JSON.stringify({ type: 'launch', executable, args, cwd, restart } satisfies ClientMessage));
  }

  stopProcess(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: 'stopProcess' } satisfies ClientMessage));
  }
}

export type { BridgeStatus };
