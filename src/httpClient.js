const http = require('http')
const { EventEmitter } = require('events')

// The Ki Pro's small web server copes badly with several connections at once, and it resets
// connections that get reused (since Node 19 the default agent keeps them alive, and Node's
// agent hands a freed socket to the next queued request even with keepAlive off).
// So: one request at a time, each on its own new connection that is closed afterwards.
const queue = []
let busy = false

function runNext() {
	if (busy || queue.length === 0) return
	busy = true
	const job = queue.shift()
	job(() => {
		busy = false
		setImmediate(runNext)
	})
}

const REQUEST_TIMEOUT = 3000

// Minimal stand-in for node-rest-client's Client: get()/post() take (url, args, callback),
// call back with (bodyBuffer, response) and return an emitter that emits 'error'.
class KiproClient extends EventEmitter {
	get(url, args, callback) {
		return this.request('GET', url, args, callback)
	}

	post(url, args, callback) {
		return this.request('POST', url, args, callback)
	}

	request(method, url, args, callback) {
		const emitter = new EventEmitter()
		const headers = Object.assign({}, (args && args.headers) || {})
		let body = args && args.data !== undefined ? String(args.data) : undefined
		if (body !== undefined) headers['Content-Length'] = Buffer.byteLength(body)

		let finished = false
		const fail = (error) => {
			if (finished) return
			finished = true
			// let the caller attach its error handler first
			setImmediate(() => emitter.emit('error', error))
		}

		headers['Connection'] = 'close'

		queue.push((release) => {
			let released = false
			const done = () => {
				if (!released) {
					released = true
					release()
				}
			}

			let req
			try {
				req = http.request(url, { method, headers, agent: false, timeout: REQUEST_TIMEOUT }, (res) => {
					const chunks = []
					res.on('data', (c) => chunks.push(c))
					res.on('error', (error) => {
						done()
						fail(error)
					})
					res.on('end', () => {
						done()
						if (finished) return
						finished = true
						callback(Buffer.concat(chunks), res)
					})
				})
			} catch (error) {
				done()
				fail(error)
				return
			}

			req.on('timeout', () => {
				const error = new Error('request timed out')
				error.code = 'ETIMEDOUT'
				req.destroy(error)
			})
			req.on('error', (error) => {
				done()
				fail(error)
			})
			req.on('close', done)
			if (body !== undefined) req.write(body)
			req.end()
		})
		runNext()
		return emitter
	}
}

module.exports = { KiproClient }
