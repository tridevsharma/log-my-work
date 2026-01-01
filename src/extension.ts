// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import JiraClient from './jiraClient';
import { Storage, QueuedWork } from './storage';

let storage: Storage;
let statusBar: vscode.StatusBarItem;
let syncInterval: NodeJS.Timeout | null = null;
let statusUpdateInterval: NodeJS.Timeout | null = null; // NEW: interval for realtime status bar updates
let queuedSyncInterval: NodeJS.Timeout | null = null; // NEW: aggressive retry loop when queue exists

// NEW: webview view + action icon
let webviewView: vscode.WebviewView | null = null;
let actionItem: vscode.StatusBarItem | null = null;

export function activate(context: vscode.ExtensionContext) {
	storage = new Storage(context);

	statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
	statusBar.tooltip = 'Log My Work - active timer';
	statusBar.show();

	// NEW: register sidebar webview view provider (view id: "logMyWork.view")
	context.subscriptions.push(vscode.window.registerWebviewViewProvider('logMyWork.view', {
		resolveWebviewView(view: vscode.WebviewView) {
			webviewView = view;
			view.webview.options = { enableScripts: true };
			view.webview.html = getWebviewHtml(view.webview, context.extensionUri);

			view.webview.onDidReceiveMessage(async (msg) => {
				// reuse existing message handling logic by reusing the same switch as before
				try {
					switch (msg.command) {
						case 'connect':
							if (msg.site && msg.email && msg.token) {
								await storage.updateSettings({ site: msg.site, email: msg.email, apiToken: msg.token });
								vscode.window.showInformationMessage('Jira settings saved.');
							} else {
								await vscode.commands.executeCommand('log-my-work.connect');
							}
							ensureQueuedSyncLoop();
							await postState();
							break;
						case 'startTimer':
							if (msg.issue) {
								const started = new Date().toISOString();
								await storage.setActiveTimer({ issueKey: msg.issue, started });
								updateStatusBar();
								vscode.window.showInformationMessage(`Timer started for ${msg.issue}`);
							} else {
								await vscode.commands.executeCommand('log-my-work.startTimer');
							}
							await postState();
							break;
						case 'stopTimer':
							if (msg.manualEnd || msg.comment || msg.logNow) {
								const active = storage.getActiveTimer();
								if (!active) { vscode.window.showInformationMessage('No active timer'); break; }
								const started = new Date(active.started);
								let endDate = msg.manualEnd ? new Date(msg.manualEnd) : new Date();
								if (isNaN(endDate.getTime())) { vscode.window.showErrorMessage('Invalid date'); break; }
								const secs = Math.max(1, Math.round((endDate.getTime() - started.getTime()) / 1000));
								const comment = msg.comment || '';
								await storage.setActiveTimer(null);
								updateStatusBar();
								const work: QueuedWork = { issueKey: active.issueKey, started: active.started, timeSpentSeconds: secs, comment };
								const settings = storage.getSettings();
								if (settings.site && settings.email && settings.apiToken) {
									const client = new JiraClient(settings.site!, settings.email!, settings.apiToken!);
									try {
										await client.createWorklog(
											work.issueKey,
											formatJiraDate(work.started),
											work.timeSpentSeconds,
											buildJiraComment(work.comment || '')
										);
										vscode.window.showInformationMessage(`Logged ${Math.round(work.timeSpentSeconds/60)}m to ${work.issueKey}`);
										// notify webview
										webviewView?.webview.postMessage({ type: 'logged', item: work });
										await postState();
										break;
									} catch {
										vscode.window.showWarningMessage('Failed to send to Jira; saved to offline queue.');
									}
								}
								await storage.addQueued(work);
								ensureQueuedSyncLoop();
								vscode.window.showInformationMessage(`Queued ${Math.round(work.timeSpentSeconds/60)}m for ${work.issueKey}`);
							} else {
								await vscode.commands.executeCommand('log-my-work.stopTimer');
							}
							await postState();
							break;
						case 'enterEndTime':
							if (msg.issue && msg.start && msg.end) {
								const s = new Date(msg.start); const e = new Date(msg.end);
								if (isNaN(s.getTime()) || isNaN(e.getTime()) || e <= s) { vscode.window.showErrorMessage('Invalid date range'); break; }
								const secs = Math.max(1, Math.round((e.getTime() - s.getTime()) / 1000));
								const comment = msg.comment || '';
								const work: QueuedWork = { issueKey: msg.issue, started: s.toISOString(), timeSpentSeconds: secs, comment };
								const settings = storage.getSettings();
								if (settings.site && settings.email && settings.apiToken) {
									const client = new JiraClient(settings.site!, settings.email!, settings.apiToken!);
									try {
										await client.createWorklog(
											work.issueKey,
											formatJiraDate(work.started),
											work.timeSpentSeconds,
											buildJiraComment(work.comment || '')
										);
										vscode.window.showInformationMessage(`Logged ${Math.round(work.timeSpentSeconds/60)}m to ${work.issueKey}`);
										await postState();
										break;
									} catch {
										vscode.window.showWarningMessage('Failed to send to Jira; saved to offline queue.');
									}
								}
								await storage.addQueued(work);
								ensureQueuedSyncLoop();
								vscode.window.showInformationMessage(`Queued ${Math.round(work.timeSpentSeconds/60)}m for ${work.issueKey}`);
							} else {
								await vscode.commands.executeCommand('log-my-work.enterEndTime');
							}
							await postState();
							break;
						case 'syncNow':
							{
								const synced = await syncQueued();
								if (synced > 0) { vscode.window.showInformationMessage(`Synced ${synced} queued item(s) to Jira`); }
								await postState();
							}
							break;
						case 'showQueue':
							await postState();
							break;
						case 'retryQueueItem':
							if (typeof msg.index === 'number') {
								await trySendIndex(msg.index);
							}
							break;
						default:
							break;
					}
				} catch (e) {
					console.error('webview action error', e);
				}
			}, undefined, context.subscriptions);

			// initial state for this view
			void postState();
		}
	}, {
		webviewOptions: { retainContextWhenHidden: true }
	}));

	// NEW: action icon to reveal sidebar (fallback to opening panel if reveal fails)
	actionItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 101);
	actionItem.text = '$(browser) Log My Work';
	actionItem.command = 'log-my-work.openView';
	actionItem.tooltip = 'Open Log My Work';
	actionItem.show();
	context.subscriptions.push(actionItem);

	// NEW: command to open/reveal the sidebar view (best-effort)
	context.subscriptions.push(vscode.commands.registerCommand('log-my-work.openView', async () => {
		try {
			// attempt to reveal the view container (package.json must declare the view with matching id/container)
			await vscode.commands.executeCommand('workbench.view.extension.logMyWork');
		} catch {
			// fallback: if reveal fails, focus the view if available by posting state (user can open from "Views" menu)
			if (webviewView) {
				await postState();
			} else {
				// as last resort open the panel UI (previous behavior)
				await vscode.commands.executeCommand('log-my-work.openPanelFallback');
			}
		}
	}));

	// NEW: fallback open-panel command (kept minimal)
	context.subscriptions.push(vscode.commands.registerCommand('log-my-work.openPanelFallback', () => {
		// create a simple panel if nothing else; reuse previous getWebviewHtml
		const p = vscode.window.createWebviewPanel('logMyWork.panel', 'Log My Work', vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
		p.webview.html = getWebviewHtml(p.webview, context.extensionUri);
		p.onDidDispose(() => {}, null, context.subscriptions);
	}));

	context.subscriptions.push(statusBar);
	
	// NEW: open panel command
	context.subscriptions.push(vscode.commands.registerCommand('log-my-work.openPanel', () => {
		if (webviewView) {
			webviewView.show();
			return;
		}
		let panel = vscode.window.createWebviewPanel('logMyWork', 'Log My Work', vscode.ViewColumn.One, {
			enableScripts: true,
			retainContextWhenHidden: true
		});
		panel.webview.html = getWebviewHtml(panel.webview, context.extensionUri);
		// receive messages from webview
		panel.webview.onDidReceiveMessage(async (msg) => {
			try {
				switch (msg.command) {
					case 'connect':
						// accept args or prompt fallback
						if (msg.site && msg.email && msg.token) {
							await storage.updateSettings({ site: msg.site, email: msg.email, apiToken: msg.token });
							vscode.window.showInformationMessage('Jira settings saved.');
						} else {
							await vscode.commands.executeCommand('log-my-work.connect');
						}
						ensureQueuedSyncLoop();
						await postState();
						break;
					case 'startTimer':
						if (msg.issue) {
							const started = new Date().toISOString();
							await storage.setActiveTimer({ issueKey: msg.issue, started });
							updateStatusBar();
							vscode.window.showInformationMessage(`Timer started for ${msg.issue}`);
						} else {
							await vscode.commands.executeCommand('log-my-work.startTimer');
						}
						await postState();
						break;
					case 'stopTimer':
						// if manualEnd provided, use it; else call existing command
						if (msg.manualEnd || msg.comment || msg.logNow) {
							const active = storage.getActiveTimer();
							if (!active) { vscode.window.showInformationMessage('No active timer'); break; }
							const started = new Date(active.started);
							let endDate = msg.manualEnd ? new Date(msg.manualEnd) : new Date();
							if (isNaN(endDate.getTime())) { vscode.window.showErrorMessage('Invalid date'); break; }
							const secs = Math.max(1, Math.round((endDate.getTime() - started.getTime()) / 1000));
							const comment = msg.comment || '';
							await storage.setActiveTimer(null);
							updateStatusBar();
							const work: QueuedWork = { issueKey: active.issueKey, started: active.started, timeSpentSeconds: secs, comment };
							const settings = storage.getSettings();
							if (settings.site && settings.email && settings.apiToken) {
								const client = new JiraClient(settings.site!, settings.email!, settings.apiToken!);
								try {
									await client.createWorklog(
										work.issueKey,
										formatJiraDate(work.started),
										work.timeSpentSeconds,
										buildJiraComment(work.comment || '')
									);
									vscode.window.showInformationMessage(`Logged ${Math.round(work.timeSpentSeconds/60)}m to ${work.issueKey}`);
									// notify webview
									panel?.webview.postMessage({ type: 'logged', item: work });
									await postState();
									break;
								} catch {
									vscode.window.showWarningMessage('Failed to send to Jira; saved to offline queue.');
								}
							}
							await storage.addQueued(work);
							ensureQueuedSyncLoop();
							vscode.window.showInformationMessage(`Queued ${Math.round(work.timeSpentSeconds/60)}m for ${work.issueKey}`);
						} else {
							await vscode.commands.executeCommand('log-my-work.stopTimer');
						}
						await postState();
						break;
					case 'enterEndTime':
						if (msg.issue && msg.start && msg.end) {
							const s = new Date(msg.start); const e = new Date(msg.end);
							if (isNaN(s.getTime()) || isNaN(e.getTime()) || e <= s) { vscode.window.showErrorMessage('Invalid date range'); break; }
							const secs = Math.max(1, Math.round((e.getTime() - s.getTime()) / 1000));
							const comment = msg.comment || '';
							const work: QueuedWork = { issueKey: msg.issue, started: s.toISOString(), timeSpentSeconds: secs, comment };
							const settings = storage.getSettings();
							if (settings.site && settings.email && settings.apiToken) {
								const client = new JiraClient(settings.site!, settings.email!, settings.apiToken!);
								try {
									await client.createWorklog(
										work.issueKey,
										formatJiraDate(work.started),
										work.timeSpentSeconds,
										buildJiraComment(work.comment || '')
									);
									vscode.window.showInformationMessage(`Logged ${Math.round(work.timeSpentSeconds/60)}m to ${work.issueKey}`);
									await postState();
									break;
								} catch {
									vscode.window.showWarningMessage('Failed to send to Jira; saved to offline queue.');
								}
							}
							await storage.addQueued(work);
							ensureQueuedSyncLoop();
							vscode.window.showInformationMessage(`Queued ${Math.round(work.timeSpentSeconds/60)}m for ${work.issueKey}`);
						} else {
							await vscode.commands.executeCommand('log-my-work.enterEndTime');
						}
						await postState();
						break;
					case 'syncNow':
						{
							const synced = await syncQueued();
							if (synced > 0) { vscode.window.showInformationMessage(`Synced ${synced} queued item(s) to Jira`); }
							await postState();
						}
						break;
					case 'showQueue':
						{
							// let webview show queue via state; if user wanted extension UI, open existing
							await postState();
						}
						break;
					default:
						break;
				}
			} catch (e) {
				console.error('webview action error', e);
			}
		}, undefined, context.subscriptions);

		panel.onDidDispose(() => { panel }, null, context.subscriptions);

		// initial state
		postState();
	}));

	context.subscriptions.push(vscode.commands.registerCommand('log-my-work.connect', async () => {
		const site = await vscode.window.showInputBox({ prompt: 'Jira site (e.g. https://your-domain.atlassian.net)' });
		if (!site) { return; }
		const email = await vscode.window.showInputBox({ prompt: 'Jira account email' });
		if (!email) { return; }
		const token = await vscode.window.showInputBox({ prompt: 'Jira API token (create one in Atlassian account)', password: true });
		if (!token) { return; }
		await storage.updateSettings({ site, email, apiToken: token });
		vscode.window.showInformationMessage('Jira settings saved.');

		// try to sync queued immediately when user connects
		const synced = await syncQueued();
		if (synced > 0) {
			vscode.window.showInformationMessage(`Synced ${synced} queued item(s) to Jira`);
		}
		ensureQueuedSyncLoop();
	}));

	context.subscriptions.push(vscode.commands.registerCommand('log-my-work.startTimer', async () => {
		const issue = await vscode.window.showInputBox({ prompt: 'Issue key (e.g. PROJ-123)' });
		if (!issue) { return; }
		const started = new Date().toISOString();
		await storage.setActiveTimer({ issueKey: issue, started });
		updateStatusBar();
		vscode.window.showInformationMessage(`Timer started for ${issue}`);
	}));

	context.subscriptions.push(vscode.commands.registerCommand('log-my-work.stopTimer', async () => {
		const active = storage.getActiveTimer();
		if (!active) { vscode.window.showInformationMessage('No active timer'); return; }
		const end = new Date();
		const started = new Date(active.started);
		const secs = Math.max(1, Math.round((end.getTime() - started.getTime()) / 1000));

		const choice = await vscode.window.showQuickPick(['Log now', 'Enter end time (manual)'], { placeHolder: 'How would you like to stop?' });
		let timeSpentSeconds = secs;
		let startedISO = active.started;
		if (choice === 'Enter end time (manual)') {
			const input = await vscode.window.showInputBox({ prompt: 'Enter end datetime (ISO or YYYY-MM-DD HH:MM)', placeHolder: new Date().toISOString() });
			if (!input) { return; }
			const endManual = new Date(input);
			if (isNaN(endManual.getTime())) { vscode.window.showErrorMessage('Invalid date'); return; }
			timeSpentSeconds = Math.max(1, Math.round((endManual.getTime() - started.getTime()) / 1000));
		}

		const comment = await vscode.window.showInputBox({ prompt: 'Optional comment for worklog' }) || '';

		await storage.setActiveTimer(null);
		updateStatusBar();

		const work: QueuedWork = { issueKey: active.issueKey, started: startedISO, timeSpentSeconds, comment };

		const settings = storage.getSettings();
		if (settings.site && settings.email && settings.apiToken) {
			const client = new JiraClient(settings.site!, settings.email!, settings.apiToken!);
			try {
				await client.createWorklog(
					work.issueKey,
					formatJiraDate(work.started),
					work.timeSpentSeconds,
					buildJiraComment(work.comment || '')
				);
				vscode.window.showInformationMessage(`Logged ${Math.round(work.timeSpentSeconds/60)}m to ${work.issueKey}`);
				return;
			} catch (err: any) {
				// fall through to queueing
				vscode.window.showWarningMessage('Failed to send to Jira; saved to offline queue.');
			}
		}

		await storage.addQueued(work);
		ensureQueuedSyncLoop();
		vscode.window.showInformationMessage(`Queued ${Math.round(work.timeSpentSeconds/60)}m for ${work.issueKey}`);
	}));

	context.subscriptions.push(vscode.commands.registerCommand('log-my-work.enterEndTime', async () => {
		// allow manual creation of a worklog without active timer
		const issue = await vscode.window.showInputBox({ prompt: 'Issue key' });
		if (!issue) { return; }
		const start = await vscode.window.showInputBox({ prompt: 'Start datetime (ISO or YYYY-MM-DD HH:MM)', placeHolder: new Date().toISOString() });
		if (!start) { return; }
		const end = await vscode.window.showInputBox({ prompt: 'End datetime (ISO or YYYY-MM-DD HH:MM)', placeHolder: new Date().toISOString() });
		if (!end) { return; }
		const s = new Date(start); const e = new Date(end);
		if (isNaN(s.getTime()) || isNaN(e.getTime()) || e <= s) { vscode.window.showErrorMessage('Invalid date range'); return; }
		const secs = Math.max(1, Math.round((e.getTime() - s.getTime()) / 1000));
		const comment = await vscode.window.showInputBox({ prompt: 'Optional comment' }) || '';
		const work: QueuedWork = { issueKey: issue, started: s.toISOString(), timeSpentSeconds: secs, comment };
		const settings = storage.getSettings();
		if (settings.site && settings.email && settings.apiToken) {
			const client = new JiraClient(settings.site!, settings.email!, settings.apiToken!);
			try {
				await client.createWorklog(
					work.issueKey,
					formatJiraDate(work.started),
					work.timeSpentSeconds,
					buildJiraComment(work.comment || '')
				);
				vscode.window.showInformationMessage(`Logged ${Math.round(work.timeSpentSeconds/60)}m to ${work.issueKey}`);
				return;
			} catch (err) {
				vscode.window.showWarningMessage('Failed to send to Jira; saved to offline queue.');
			}
		}
		await storage.addQueued(work);
		ensureQueuedSyncLoop();
		vscode.window.showInformationMessage(`Queued ${Math.round(work.timeSpentSeconds/60)}m for ${work.issueKey}`);
	}));

	context.subscriptions.push(vscode.commands.registerCommand('log-my-work.syncNow', async () => {
		const synced = await syncQueued();
		if (synced > 0) {
			vscode.window.showInformationMessage(`Synced ${synced} queued item(s) to Jira`);
		} else {
			vscode.window.showInformationMessage('No queued items were synced');
		}
	}));

	context.subscriptions.push(vscode.commands.registerCommand('log-my-work.showQueue', async () => {
		const q = storage.getQueued();
		if (!q.length) { vscode.window.showInformationMessage('Offline queue empty'); return; }
		const pick = await vscode.window.showQuickPick(q.map((w, i) => `${i+1}. ${w.issueKey} ${Math.round(w.timeSpentSeconds/60)}m ${w.started}`), { canPickMany: false });
		if (!pick) { return; }
		const idx = parseInt(pick.split('.')[0], 10) - 1;
		const action = await vscode.window.showQuickPick(['Remove', 'Retry now'], { placeHolder: 'Queue action' });
		if (action === 'Remove') { await storage.removeQueuedAt(idx); vscode.window.showInformationMessage('Removed'); }
		if (action === 'Retry now') { await trySendIndex(idx); }
	}));

	// periodic sync every 5 minutes
	syncInterval = setInterval(() => { void syncQueued(); }, 1000 * 60 * 5);

	updateStatusBar();
	// ensure status updater state is correct on activation
if (statusUpdateInterval) { /* noop */ } // keep linter happy

	// start queued sync loop if appropriate on activation
	ensureQueuedSyncLoop();

	console.log('Log My Work extension activated');
}

async function trySendIndex(index: number) {
	const q = storage.getQueued();
	if (index < 0 || index >= q.length) { return; }
	const w = q[index];
	const settings = storage.getSettings();
	if (!settings.site || !settings.email || !settings.apiToken) { vscode.window.showErrorMessage('Jira not configured'); return; }
	const client = new JiraClient(settings.site!, settings.email!, settings.apiToken!);
	try {
		await client.createWorklog(
			w.issueKey,
			formatJiraDate(w.started),
			w.timeSpentSeconds,
			buildJiraComment(w.comment || '')
		);
		await storage.removeQueuedAt(index);
		vscode.window.showInformationMessage(`Synced ${w.issueKey}`);
		// notify webview of synced item
		webviewView?.webview.postMessage({ type: 'synced', item: w });
		await postState();
	} catch (err: any) {
		vscode.window.showErrorMessage(`Failed to sync: ${err.message || err}`);
	}
}

async function syncQueued(): Promise<number> {
	const q = storage.getQueued();
	if (!q.length) { return 0; }
	const settings = storage.getSettings();
	if (!settings.site || !settings.email || !settings.apiToken) { return 0; }
	const client = new JiraClient(settings.site!, settings.email!, settings.apiToken!);
	let syncedCount = 0;
	for (let i = 0; i < q.length; ) {
		const item = q[i];
		try {
			await client.createWorklog(
				item.issueKey,
				formatJiraDate(item.started),
				item.timeSpentSeconds,
				buildJiraComment(item.comment || '')
			);
			await storage.removeQueuedAt(i);
			syncedCount++;
			vscode.window.showInformationMessage(`Synced queued: ${item.issueKey} ${Math.round(item.timeSpentSeconds/60)}m`);
			// notify webview
			webviewView?.webview.postMessage({ type: 'synced', item });
			// do not increment i because queue shrank
		} catch (err) {
			// stop trying further on first failure to avoid rapid retries
			break;
		}
	}
	// post refreshed state
	await postState();
	return syncedCount;
}

// NEW: start a short-interval loop to attempt syncing queued items while queue exists and settings are present
function ensureQueuedSyncLoop() {
	// if already running, nothing to do
	if (queuedSyncInterval) { return; }

	// if no queued items or settings missing, don't start
	const q = storage.getQueued();
	const settings = storage.getSettings();
	if (!q.length || !settings.site || !settings.email || !settings.apiToken) { return; }

	// try an immediate sync, then start interval
	void (async () => {
		const synced = await syncQueued();
		if (synced > 0) {
			vscode.window.showInformationMessage(`Synced ${synced} queued item(s) to Jira`);
		}
	})();

	queuedSyncInterval = setInterval(async () => {
		const q2 = storage.getQueued();
		const s2 = storage.getSettings();
		if (!q2.length || !s2.site || !s2.email || !s2.apiToken) {
			if (queuedSyncInterval) { clearInterval(queuedSyncInterval); queuedSyncInterval = null; }
			return;
		}
		const synced = await syncQueued();
		if (synced > 0) {
			// keep running if there are still queued items; they'll be cleared by syncQueued()
			// if queue empties, ensureQueuedSyncLoop will clear the interval on next tick
		}
	}, 10000); // try every 10s while there are queued items (fixed numeric literal)
}

// NEW: stop queued sync loop helper
function stopQueuedSyncLoop() {
	if (queuedSyncInterval) { clearInterval(queuedSyncInterval); queuedSyncInterval = null; }
}

function updateStatusBar() {
	const active = storage.getActiveTimer();
	if (active) {
		const started = new Date(active.started);
		const elapsedMs = Date.now() - started.getTime();
		const totalSeconds = Math.max(0, Math.round(elapsedMs / 1000));
		const mins = Math.floor(totalSeconds / 60);
		const secs = totalSeconds % 60;
		const pad = (n: number) => n.toString().padStart(2, '0');
		statusBar.text = `$(clock) ${active.issueKey} ${mins}m ${pad(secs)}s`;

		// start realtime updater if not already running
		if (!statusUpdateInterval) {
			statusUpdateInterval = setInterval(() => {
				try { updateStatusBar(); } catch { /* ignore */ }
			}, 1000);
		}
	} else {
		statusBar.text = `$(clock) No active timer`;
		// stop realtime updater if running
		if (statusUpdateInterval) { clearInterval(statusUpdateInterval); statusUpdateInterval = null; }
	}
}

// NEW helper: send current extension state to webview (sidebar)
async function postState() {
	// prefer sidebar view, fallback to nothing
	const target = webviewView?.webview;
	if (!target) { return; }
	try {
		const s = storage.getSettings();
		const a = storage.getActiveTimer();
		const q = storage.getQueued();
		target.postMessage({ type: 'state', settings: s, active: a, queue: q });
	} catch { /* ignore */ }
}

// NEW: webview html (load from separate files)
function getWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri) {
	const nonce = Date.now().toString(36);

	// Read CSS and JS files
	const fs = require('fs');
	const path = require('path');
	const cssPath = path.join(extensionUri.fsPath, 'src', 'webview.css');
	const jsPath = path.join(extensionUri.fsPath, 'src', 'webview.js');
	const htmlPath = path.join(extensionUri.fsPath, 'src', 'webview.html');

	let styles = '';
	let script = '';
	let html = '';

	try {
		styles = fs.readFileSync(cssPath, 'utf-8');
		script = fs.readFileSync(jsPath, 'utf-8');
		html = fs.readFileSync(htmlPath, 'utf-8');
	} catch (e) {
		console.error('Failed to load webview files:', e);
		return '<p>Error loading webview</p>';
	}

	// Replace placeholders
	html = html.replace('${nonce}', nonce);
	html = html.replace('${styles}', styles);
	html = html.replace('${script}', script);

	return html;
}

// NEW helpers
function buildJiraComment(text: string) {
	return {
		type: 'doc',
		version: 1,
		content: [
			{
				type: 'paragraph',
				content: text ? [{ type: 'text', text }] : []
			}
		]
	};
}

// convert ISO datetime to Jira worklog format (YYYY-MM-DDTHH:mm:ss.SSS+0000)
function formatJiraDate(iso: string): string {
	const d = new Date(iso);
	if (isNaN(d.getTime())) { return iso; }
	const pad = (n: number, len = 2) => n.toString().padStart(len, '0');
	const YYYY = d.getFullYear();
	const MM = pad(d.getMonth() + 1);
	const DD = pad(d.getDate());
	const hh = pad(d.getHours());
	const mm = pad(d.getMinutes());
	const ss = pad(d.getSeconds());
	const ms = pad(d.getMilliseconds(), 3);
	// timezone offset in minutes (note sign)
	const offsetMin = -d.getTimezoneOffset();
	const sign = offsetMin >= 0 ? '+' : '-';
	const absMin = Math.abs(offsetMin);
	const offH = pad(Math.floor(absMin / 60));
	const offM = pad(absMin % 60);
	// Jira expects +HHMM (no colon)
	return `${YYYY}-${MM}-${DD}T${hh}:${mm}:${ss}.${ms}${sign}${offH}${offM}`;
}

export function deactivate() {
	if (syncInterval) { clearInterval(syncInterval); syncInterval = null; }
	if (statusUpdateInterval) { clearInterval(statusUpdateInterval); statusUpdateInterval = null; } // NEW: clear realtime updater
	if (queuedSyncInterval) { clearInterval(queuedSyncInterval); queuedSyncInterval = null; } // NEW: clear queued sync loop
	// clear webview/action
	if (actionItem) { actionItem.dispose(); actionItem = null; }
	// no panel variable now
	if (webviewView) { /* nothing to dispose; view lifecycle managed by VSCode */ webviewView = null; }
}
