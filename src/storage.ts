import * as vscode from 'vscode';

export type Settings = {
  site?: string;
  email?: string;
  apiToken?: string;
};

export type QueuedWork = {
  issueKey: string;
  started: string;
  timeSpentSeconds: number;
  comment?: string;
};

export class Storage {
  private context: vscode.ExtensionContext;

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
  }

  getSettings(): Settings {
    return this.context.globalState.get('lmw.settings', {});
  }

  async updateSettings(s: Settings) {
    await this.context.globalState.update('lmw.settings', s);
  }

  getQueued(): QueuedWork[] {
    return this.context.globalState.get('lmw.queue', [] as QueuedWork[]);
  }

  async addQueued(w: QueuedWork) {
    const q = this.getQueued();
    q.push(w);
    await this.context.globalState.update('lmw.queue', q);
  }

  async removeQueuedAt(index: number) {
    const q = this.getQueued();
    if (index >= 0 && index < q.length) {
      q.splice(index, 1);
      await this.context.globalState.update('lmw.queue', q);
    }
  }

  getActiveTimer(): { issueKey: string; started: string } | null {
    return this.context.workspaceState.get('lmw.active', null);
  }

  async setActiveTimer(v: { issueKey: string; started: string } | null) {
    await this.context.workspaceState.update('lmw.active', v);
  }
}

export default Storage;
