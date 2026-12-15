const { InstanceStatus } = require('@companion-module/base')

const Client = require('node-rest-client').Client
const http = require('http')

// Since Node 19 the default HTTP agent keeps connections open for reuse. The Ki Pro's small
// web server closes idle connections on its side, so reusing one fails with ECONNRESET.
// Use a dedicated agent that opens a fresh connection for every request.
const kiproAgent = new http.Agent({ keepAlive: false, maxSockets: 4 })

module.exports = {
	startConnectTimer() {
		let timeout = 5000

		// Stop the timer if it was already running
		this.stopConnectTimer()

		this.log('debug', 'Starting connection timer')
		// Create a reconnect timer to watch the socket. If disconnected try to connect.
		this.connectTimer = setInterval(
			function () {
				//Auth Enabled
				if (this.config.password && this.config.password !== '') {
					if (!this.authenticated) {
						//Not Authenticated so send password
						this.doAuthenticate()
					} else {
						//Authenticated so connect
						this.doConnect()
					}
				} else {
					//Auth Disabled
					this.doConnect()
				}
			}.bind(this),
			timeout,
		)
	},

	stopConnectTimer() {
		if (this.connectTimer !== undefined) {
			this.log('debug', 'Stopping connection timer')
			clearInterval(this.connectTimer)
			delete this.connectTimer
		}
	},

	startRequestTimer() {
		// Stop the timer if it was already running
		this.stopRequestTimer()
		this.stopConnectTimer()

		let refreshRate = 50000 //Keep connection alive for authentication if polling is disabled

		if (this.config.polling) {
			refreshRate = this.config.pollingRate
		}

		this.log('debug', 'Starting request timer')
		this.requestTimer = setInterval(
			function () {
				this.doRequestUpdate()
			}.bind(this),
			refreshRate,
		)
	},

	stopRequestTimer() {
		if (this.requestTimer !== undefined) {
			this.log('debug', 'Stopping request timer')
			clearInterval(this.requestTimer)
			delete this.requestTimer
		}
	},

	doAuthenticate() {
		if (!this.waiting) {
			this.waiting = true

			let data = 'password_provided=' + this.config.password

			var args = {
				data: data,
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					'User-Agent': 'curl/7.64.1',
					Accept: '*/*',
				},
			}

			let client = this.newClient('auth')

			client
				.post(
					'http://' + this.config.host + '/authenticator/login',
					args,
					function (data, response) {
						this.handleReply(null, { data: data, response: response }, 'auth')
					}.bind(this),
				)
				.on(
					'error',
					function (error) {
						this.handleReply(true, { error: error }, 'auth')
					}.bind(this),
				)
		}
	},

	// How many poll failures in a row before the connection is treated as lost
	// (original module dropped the connection on the first failure)
	maxPollFailures: 3,
	// How many connect/auth failures in a row before the status turns red
	maxConnectFailures: 3,
	// How many failed direct reads of one parameter before it is no longer polled
	maxParamGetFailures: 3,

	newClient(source, onDone, param = '') {
		let client = new Client({ connection: { agent: kiproAgent } })
		// parse errors (invalid JSON etc.) are emitted on the Client, not on the request
		client.on(
			'error',
			function (error) {
				if (onDone) onDone()
				this.handleReply(true, { error: { code: 'BAD_RESPONSE', message: String(error).slice(0, 120) } }, source, param)
			}.bind(this),
		)
		return client
	},

	// The unit answered a direct read with no value (e.g. {}): it doesn't have that parameter
	paramGetEmpty(param) {
		let f = (this.paramGetFailures[param] || 0) + 1
		this.paramGetFailures[param] = f
		if (f >= this.maxParamGetFailures && !this.paramGetDisabled[param]) {
			this.paramGetDisabled[param] = true
			this.log('info', param + ' is not available on this unit - no longer reading it')
		}
	},

	verboseLog(msg) {
		if (this.config && this.config.verbose) {
			this.log('debug', msg)
		}
	},

	// mode: 'error' = report and turn red, 'quiet' = reconnect without turning red,
	// 'silent' = still down, keep retrying without repeating the error every 5 s
	dropConnection(reason, mode = 'error') {
		if (mode === 'quiet') {
			this.log('warn', 'KiPro request failed: ' + reason + ' - reconnecting')
		} else if (mode === 'silent') {
			this.log('debug', 'Still no answer from KiPro: ' + reason)
		} else {
			this.log('error', 'Connection to KiPro lost: ' + reason)
			this.updateStatus(InstanceStatus.ConnectionFailure, reason)
		}
		this.authenticated = false
		this.authToken = ''
		this.connectionID = 0
		this.pollFailures = 0
		this.stopRequestTimer()
		this.startConnectTimer()
		this.waiting = false
	},

	// source: 'auth' | 'connect' | 'poll' | 'paramget' | 'clips' | 'command'
	handleReply(err, data, source = 'poll', param = '') {
		let objJson = {}

		// Work out whether this reply is a failure, and why
		let failure = null
		if (err) {
			if (data['error'] && data['error']['code'] == 'HPE_UNEXPECTED_CONTENT_LENGTH') {
				this.log('warn', 'Non-compliant header recieved. Polling disabled. See help file for details')
				this.updateStatus(InstanceStatus.Ok, 'No Polling')
				this.config.polling = false
				this.saveConfig()
				this.authenticated = false
				this.authToken = ''
				this.connectionID = 0
				this.stopRequestTimer()
				this.stopConnectTimer()
				this.waiting = false
				return
			}
			let e = data && data['error']
			failure = (e && (e.code || e.message)) || 'request error'
		} else if (data.response && data.response.statusCode !== 200) {
			failure = 'HTTP status ' + data.response.statusCode
		}

		if (failure) {
			switch (source) {
				case 'paramget': {
					// Optional direct parameter reads - a model that doesn't have the parameter
					// (e.g. Ki Pro GO) must never affect the connection status.
					if (err && data.error && data.error.code !== 'BAD_RESPONSE') {
						// network error - unit offline, the poll deals with that
						return
					}
					let f = (this.paramGetFailures[param] || 0) + 1
					this.paramGetFailures[param] = f
					this.verboseLog('Reading ' + param + ' failed (' + failure + ')')
					if (f >= this.maxParamGetFailures && !this.paramGetDisabled[param]) {
						this.paramGetDisabled[param] = true
						this.log(
							'warn',
							'Reading ' + param + ' keeps failing (' + failure + ') - no longer polling it on this unit',
						)
					}
					return
				}

				case 'command':
					// A rejected command (e.g. a parameter this model does not have) is not a lost connection.
					// If the unit is really unreachable, the poll will notice.
					this.log('warn', 'Command failed (' + failure + ')')
					return

				case 'clips':
					this.log('warn', 'Clip list request failed (' + failure + ')')
					return

				case 'poll':
					this.waiting = false
					this.pollFailures = (this.pollFailures || 0) + 1
					if (this.pollFailures < this.maxPollFailures) {
						this.log('warn', 'Poll failed (' + failure + '), ' + this.pollFailures + '/' + this.maxPollFailures)
						return
					}
					if (err && data.error.code !== 'BAD_RESPONSE') {
						// No answer at all from the unit: it really is unreachable
						this.dropConnection('poll failed ' + this.pollFailures + 'x (' + failure + ')')
						return
					}
					// The unit answered, it just rejected the event request. It is still reachable,
					// so re-open the event connection quietly instead of going red.
					this.pollFailures = 0
					this.quietReconnects = (this.quietReconnects || 0) + 1
					if (this.quietReconnects > 2) {
						this.eventPollDisabled = true
						this.log(
							'warn',
							'This unit keeps rejecting wait_for_config_events (' +
								failure +
								'). Event polling stopped; reading timecode/transport state directly instead.',
						)
						this.updateStatus(InstanceStatus.Ok, 'Direct polling (no events)')
						return
					}
					this.log('warn', 'Poll rejected (' + failure + '), re-opening event connection')
					this.connectionID = 0
					this.stopRequestTimer()
					this.doConnect()
					return

				default:
					// connect / auth failure. A single reset or timeout is usually the Ki Pro's web
					// server dropping one request, so retry quietly and only show an error after 3 in a row.
					this.connectFailures = (this.connectFailures || 0) + 1
					let n = this.connectFailures
					this.dropConnection(
						source + ' failed (' + failure + ')',
						n < this.maxConnectFailures ? 'quiet' : n === this.maxConnectFailures ? 'error' : 'silent',
					)
					return
			}
		}

		// Successful reply
		if (source === 'poll') {
			this.pollFailures = 0
			this.quietReconnects = 0
			this.waiting = false
		} else if (source === 'connect' || source === 'auth') {
			this.waiting = false
		}

		let body = data.data
		let hasBody =
			body && (Buffer.isBuffer(body) || typeof body === 'string' ? body.length > 0 : typeof body === 'object')
		if (hasBody && (source === 'poll' || source === 'paramget')) {
			let raw = typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body.toString()
			if (source === 'paramget' || raw.length > 2) {
				this.verboseLog((source === 'poll' ? 'Events' : param) + ' reply: ' + raw.slice(0, 400))
			}
		}
		if (hasBody) {
			try {
				objJson = Buffer.isBuffer(body) || typeof body === 'string' ? JSON.parse(body.toString()) : body
				//If connection response
				if (objJson['connectionid'] != undefined) {
					this.processConnection(objJson)
				}
				//Clips response
				else if (objJson['clips'] != undefined) {
					this.processClips(objJson['clips'])
				}
				//login Response
				else if (objJson['login'] !== undefined) {
					this.processLogin(objJson['login'], data.response.headers)
				}
				//Poll response
				else if (source === 'paramget') {
					if (this.processPollingResponse(objJson, false) > 0) {
						this.paramGetFailures[param] = 0
					} else {
						this.paramGetEmpty(param)
					}
				} else if (this.config.polling) {
					//Polling is active so update the variables
					this.processPollingResponse(objJson, source === 'poll')
				}
			} catch (error) {
				this.verboseLog('Could not parse ' + source + ' reply: ' + error.message)
			}
		}
	},

	processCurrentSpeed(speed) {
		switch (speed) {
			case 2:
				this.state['TransportState'] = 'FORWARD_2X'
				break
			case 4:
				this.state['TransportState'] = 'FORWARD_4X'
				break
			case 8:
				this.state['TransportState'] = 'FORWARD_8X'
				break
			case 16:
				this.state['TransportState'] = 'FORWARD_16X'
				break
			case 32:
				this.state['TransportState'] = 'FORWARD_32X'
				break
			case -1:
				this.state['TransportState'] = 'REVERSE'
				break
			case -2:
				this.state['TransportState'] = 'REVERSE_2X'
				break
			case -4:
				this.state['TransportState'] = 'REVERSE_4X'
				break
			case -8:
				this.state['TransportState'] = 'REVERSE_8X'
				break
			case -16:
				this.state['TransportState'] = 'REVERSE_16X'
				break
			case -32:
				this.state['TransportState'] = 'REVERSE_32X'
				break
		}

		this.checkVariables()
		this.checkFeedbacks()

		return 1
	},

	processCurrentState(state) {
		switch (state) {
			//Cases 3-7 and 9-13 are handled by eParamID_TransportCurrentSpeed
			case 0:
				this.state['TransportState'] = 'UNKNOWN'
				break
			case 1:
				this.state['TransportState'] = 'IDLE'
				break
			case 2:
				this.state['TransportState'] = 'RECORDING'
				break
			case 3:
				this.state['TransportState'] = 'FORWARD'
				break
			case 8:
				this.state['TransportState'] = 'FORWARD_STEP'
				break
			case 14:
				this.state['TransportState'] = 'REVERSE_STEP'
				break
			case 15:
				this.state['TransportState'] = 'PAUSED'
				break
			case 16:
				this.state['TransportState'] = 'IDLE_ERROR'
				break
			case 17:
				this.state['TransportState'] = 'RECORD_ERROR'
				break
			case 18:
				this.state['TransportState'] = 'PLAY_ERROR'
				break
			case 19:
				this.state['TransportState'] = 'PAUSE_ERROR'
				break
			case 20:
				this.state['TransportState'] = 'SHUTDOWN'
				break
		}

		this.checkVariables()
		this.checkFeedbacks()

		return 1
	},

	processTimecode(fullTimecode) {
		let timecode = String(fullTimecode).split(/:|;|\./)
		if (timecode.length < 4) {
			this.verboseLog('Ignoring timecode value "' + fullTimecode + '"')
			return 0
		}

		this.state['TC_hours'] = timecode[0]
		this.state['TC_min'] = timecode[1]
		this.state['TC_sec'] = timecode[2]
		this.state['TC_frames'] = timecode[3]

		this.checkVariables()
		this.checkFeedbacks()

		return 1
	},

	processLogin(loginStatus, headers) {
		if (loginStatus === 'success') {
			this.authenticated = true
			this.authToken = headers['set-cookie'][0]
			this.connectionID = 0
			this.log('debug', 'Authenticated')
		} else if (loginStatus === 'Login Failed - Passwords did not match') {
			this.updateStatus(InstanceStatus.ConnectionFailure, 'Password does not match')
			this.authenticated = false
			this.authToken = ''
			this.connectionID = 0
			this.log('error', 'Password does not match')
		} else {
			this.updateStatus(InstanceStatus.ConnectionFailure, 'Authentication Error')
			this.authenticated = false
			this.authToken = ''
			this.connectionID = 0
			this.log('error', 'Authentication Error')
		}
		return 1
	},

	processConnection(objJson) {
		this.connectionID = Number(objJson['connectionid'])
		if (this.connectionID) {
			this.pollFailures = 0
			this.connectFailures = 0
			this.updateStatus(InstanceStatus.Ok)
			this.log('debug', 'Connected')
			this.doGetClips()
			this.stopConnectTimer()
			this.startRequestTimer()
			// Success

			if (this.config.polling) {
				//Polling is active so update the variables
				if (objJson['configevents'] != undefined) {
					//This will pick up initial values on connection
					this.processPollingResponse(objJson['configevents'], false)
				}
			}
		} else {
			this.log('error', 'Connection Error')
			this.updateStatus(InstanceStatus.ConnectionFailure)
			this.authenticated = false
			this.authToken = ''
			this.connectionID = 0
			this.stopRequestTimer()
			this.startConnectTimer()
			this.waiting = false
		}
		return 1
	},

	processClips(clips) {
		this.availableClips = []
		for (let clip of clips) {
			this.availableClips.push({
				id: clip['clipname'],
				label: clip['clipname'],
			})
		}
		this.actions()
		return 1
	},

	// Handles the three reply formats seen across Ki Pro models:
	//  - events:       [{ param_id, str_value, int_value }]       (Ki Pro / Ultra)
	//  - direct get:   { name, value, value_name }
	//  - key/value:    [{ "eParamID_X": "value", ... }]           (Ki Pro GO / GO2)
	// fromEvent: true when the values came from wait_for_config_events
	processPollingResponse(objJson, fromEvent = true) {
		if (!Array.isArray(objJson)) {
			objJson = [objJson]
		}

		let found = 0
		for (let item of objJson) {
			if (!item || typeof item !== 'object') continue
			try {
				if (item['param_id'] !== undefined || item['name'] !== undefined) {
					let id = item['param_id'] !== undefined ? item['param_id'] : item['name']
					const first = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '')
					this.processParam(
						id,
						first(item['str_value'], item['value'], item['value_name']),
						first(item['int_value'], item['value']),
						fromEvent && item['param_id'] !== undefined,
					)
					found++
				} else {
					for (let key of Object.keys(item)) {
						if (key.startsWith('eParamID_')) {
							this.processParam(key, item[key], item[key], fromEvent)
							found++
						}
					}
				}
			} catch (error) {
				this.verboseLog('Could not process item ' + JSON.stringify(item).slice(0, 200) + ': ' + error.message)
			}
		}
		return found
	},

	processParam(id, str, int, fromEvent) {
		switch (id) {
			case 'eParamID_DisplayTimecode': // Ki Pro / Ki Pro Ultra
			case 'eParamID_TransportTimecode': // Ki Pro GO / GO2
				// only timecode arriving as an event counts - direct reads keep going until events deliver it
				if (fromEvent) this.lastTimecodeUpdate = Date.now()
				if (!/^\d{1,2}[:;.]\d{2}[:;.]\d{2}[:;.]\d{2}$/.test(String(str).trim())) {
					this.verboseLog('Ignoring ' + id + ' value "' + str + '"')
					return
				}
				// remember which timecode parameter this unit uses, so only that one is read directly
				this.timecodeParam = id
				this.processTimecode(String(str).trim())
				break
			case 'eParamID_TransportCurrentSpeed':
				this.processCurrentSpeed(Number(str))
				break
			case 'eParamID_TransportState':
				this.processCurrentState(Number(int))
				break
			case 'eParamID_MediaState':
				this.state['MediaState'] = str
				this.checkVariables()
				this.checkFeedbacks()
				break
			case 'eParamID_CurrentClip':
				this.state['CurrentClip'] = str
				this.checkVariables()
				break
			case 'eParamID_CurrentMediaAvailable':
				this.state['MediaAvailable'] = int + '%'
				this.checkVariables()
				break
			case 'eParamID_SysName':
				this.state['SystemName'] = str
				this.checkVariables()
				break
			case 'eParamID_MediaUpdated':
				if (fromEvent) this.doGetClips()
				break
		}
	},

	doCommand(cmd) {
		let args = {
			headers: {},
		}

		if (this.config.password !== '') {
			args.headers['Cookie'] = this.authToken
		}

		let client = this.newClient('command')

		client
			.get(
				'http://' + this.config.host + '/config?action=set&paramid=eParamID_' + cmd,
				args,
				function (data, response) {
					this.handleReply(null, { data: data, response: response }, 'command')
				}.bind(this),
			)
			.on(
				'error',
				function (error) {
					this.handleReply(true, { error: error }, 'command')
				}.bind(this),
			)
	},

	doConnect() {
		if (!this.waiting) {
			this.waiting = true

			let args = {
				headers: {},
			}

			if (this.authenticated) {
				args.headers['Cookie'] = this.authToken
			}

			let client = this.newClient('connect')

			client
				.get(
					'http://' + this.config.host + '/json?action=connect&configid=0',
					args,
					function (data, response) {
						this.handleReply(null, { data: data, response: response }, 'connect')
					}.bind(this),
				)
				.on(
					'error',
					function (error) {
						this.handleReply(true, { error: error }, 'connect')
					}.bind(this),
				)
		}
	},

	doGetClips() {
		let args = {
			headers: {},
		}

		if (this.authenticated) {
			args.headers['Cookie'] = this.authToken
		}

		let client = this.newClient('clips')

		client
			.get(
				'http://' + this.config.host + '/clips?action=get_clips',
				args,
				function (data, response) {
					this.handleReply(null, { data: data, response: response }, 'clips')
				}.bind(this),
			)
			.on(
				'error',
				function (error) {
					this.handleReply(true, { error: error }, 'clips')
				}.bind(this),
			)
	},

	doRequestUpdate() {
		let args = {
			headers: {},
		}

		if (this.authenticated) {
			args.headers['Cookie'] = this.authToken
		}

		if (!this.waiting && !this.eventPollDisabled) {
			this.waiting = true

			this.newClient('poll')
				.get(
					'http://' +
						this.config.host +
						'/json?action=wait_for_config_events&configid=0&connectionid=' +
						this.connectionID,
					args,
					function (data, response) {
						this.handleReply(null, { data: data, response: response }, 'poll')
					}.bind(this),
				)
				.on(
					'error',
					function (error) {
						this.handleReply(true, { error: error }, 'poll')
					}.bind(this),
				)
		}

		if (!this.config.polling) return

		// Direct reads, for units that don't deliver everything as events (e.g. Ki Pro GO)
		let params = ['eParamID_MediaState']
		let tcStale = !this.lastTimecodeUpdate || Date.now() - this.lastTimecodeUpdate > 1000
		if (this.eventPollDisabled || tcStale) {
			if (this.timecodeParam) params.push(this.timecodeParam)
			else params.push('eParamID_DisplayTimecode', 'eParamID_TransportTimecode')
			params.push('eParamID_TransportState')
		}
		if (this.eventPollDisabled) params.push('eParamID_CurrentClip')
		for (let param of params) {
			this.doParamGet(param, args)
		}
	},

	doParamGet(param, args) {
		if (this.paramGetDisabled[param] || this.paramGetInFlight[param]) return
		this.paramGetInFlight[param] = true
		const done = () => (this.paramGetInFlight[param] = false)
		this.newClient('paramget', done, param)
			.get(
				'http://' + this.config.host + '/json?action=get&paramid=' + param,
				args,
				function (data, response) {
					done()
					this.handleReply(null, { data: data, response: response }, 'paramget', param)
				}.bind(this),
			)
			.on(
				'error',
				function (error) {
					done()
					this.handleReply(true, { error: error }, 'paramget', param)
				}.bind(this),
			)
	},
}
