(function() {
	const vscode = acquireVsCodeApi();

	let currentState = {
		settings: {},
		active: null,
		queue: []
	};

	let timerIntervalId = null;

	// Initialize placeholders with timestamps
	function initDatetimeInputs() {
		const now = new Date();
		const iso = now.toISOString().slice(0, 16);
		document.getElementById('endStart').value = iso;
		document.getElementById('endEnd').value = iso;
	}

	// Update timer display every second
	function startTimerDisplay() {
		if (timerIntervalId) clearInterval(timerIntervalId);

		timerIntervalId = setInterval(() => {
			if (currentState.active) {
				const started = new Date(currentState.active.started);
				const elapsed = Math.floor((Date.now() - started.getTime()) / 1000);
				const mins = Math.floor(elapsed / 60);
				const secs = elapsed % 60;
				document.getElementById('timerElapsed').textContent = 
					`${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
			}
		}, 1000);
	}

	// Update UI based on state
	function updateUI() {
		// Connection status
		if (currentState.settings && currentState.settings.site) {
			document.getElementById('connectedBadge').classList.remove('hidden');
			document.getElementById('notConnectedBadge').classList.add('hidden');
			// Pre-fill connection fields
			document.getElementById('site').value = currentState.settings.site;
			document.getElementById('email').value = currentState.settings.email || '';
			// Don't pre-fill token for security
		} else {
			document.getElementById('connectedBadge').classList.add('hidden');
			document.getElementById('notConnectedBadge').classList.remove('hidden');
		}

		// Timer display
		if (currentState.active) {
			document.getElementById('noTimer').classList.add('hidden');
			document.getElementById('startTimerForm').classList.add('hidden');
			document.getElementById('timerDisplay').classList.remove('hidden');
			document.getElementById('timerIssue').textContent = currentState.active.issueKey;
			startTimerDisplay();
		} else {
			document.getElementById('noTimer').classList.remove('hidden');
			document.getElementById('startTimerForm').classList.remove('hidden');
			document.getElementById('timerDisplay').classList.add('hidden');
			if (timerIntervalId) clearInterval(timerIntervalId);
		}

		// Queue display
		if (currentState.queue && currentState.queue.length > 0) {
			document.getElementById('queueEmpty').classList.add('hidden');
			document.getElementById('queueList').classList.remove('hidden');
			
			const queueList = document.getElementById('queueList');
			queueList.innerHTML = currentState.queue.map((item, idx) => `
				<div class="queue-item">
					<div class="queue-item-info">
						<div class="queue-item-key">${item.issueKey}</div>
						<div class="queue-item-time">${Math.round(item.timeSpentSeconds / 60)}m • ${new Date(item.started).toLocaleString()}</div>
					</div>
					<button class="queue-item-btn" onclick="retryQueue(${idx})">Retry</button>
				</div>
			`).join('');
		} else {
			document.getElementById('queueEmpty').classList.remove('hidden');
			document.getElementById('queueList').classList.add('hidden');
		}

		// Debug state
		document.getElementById('stateArea').textContent = JSON.stringify({
			connected: !!currentState.settings.site,
			activeIssue: currentState.active?.issueKey || 'none',
			queuedItems: currentState.queue.length
		}, null, 2);
	}

	// Event listeners
	document.getElementById('connectBtn').addEventListener('click', () => {
		vscode.postMessage({
			command: 'connect',
			site: document.getElementById('site').value,
			email: document.getElementById('email').value,
			token: document.getElementById('token').value
		});
	});

	document.getElementById('startBtn').addEventListener('click', () => {
		vscode.postMessage({
			command: 'startTimer',
			issue: document.getElementById('startIssue').value
		});
	});

	document.getElementById('stopBtn').addEventListener('click', () => {
		vscode.postMessage({
			command: 'stopTimer',
			comment: document.getElementById('stopComment').value || undefined
		});
	});

	document.getElementById('enterBtn').addEventListener('click', () => {
		vscode.postMessage({
			command: 'enterEndTime',
			issue: document.getElementById('endIssue').value,
			start: document.getElementById('endStart').value,
			end: document.getElementById('endEnd').value,
			comment: document.getElementById('endComment').value
		});
	});

	document.getElementById('syncBtn').addEventListener('click', () => {
		vscode.postMessage({ command: 'syncNow' });
	});

	document.getElementById('showQueueBtn').addEventListener('click', () => {
		vscode.postMessage({ command: 'showQueue' });
	});

	// Global retry function
	window.retryQueue = function(idx) {
		const item = currentState.queue[idx];
		if (item) {
			vscode.postMessage({
				command: 'retryQueueItem',
				index: idx
			});
		}
	};

	// Message receiver
	window.addEventListener('message', (event) => {
		const msg = event.data;

		if (msg.type === 'state') {
			currentState.settings = msg.settings || {};
			currentState.active = msg.active || null;
			currentState.queue = msg.queue || [];
			updateUI();
		} else if (msg.type === 'synced' || msg.type === 'logged') {
			// Notify user
			console.log(msg.type, msg.item);
		}
	});

	// Initialize
	initDatetimeInputs();
	updateUI();
})();
