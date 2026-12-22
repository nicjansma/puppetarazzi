/**
 * Plugin: 0rtt
 *
 * Verifies the site advertises TLS 1.3 0-RTT (Early Data) support.
 *
 * Puppeteer/Chrome doesn't expose this, so a separate TLS 1.3 connection is made
 * from Node to the page's host.  After the handshake, the server sends a
 * NewSessionTicket; if 0-RTT is enabled, the ticket's `early_data` extension
 * contains a non-zero `max_early_data_size`.
 *
 * Node exposes the ticket as a DER-encoded OpenSSL SSL_SESSION, where
 * `max_early_data` is stored as context tag [15].
 *
 * Note this verifies the server *advertises* 0-RTT, not that it will accept
 * Early Data on resumption.  Only TLS over TCP is tested (not HTTP/3 / QUIC).
 *
 * @param {Puppetarazzi} puppetarazzi Puppetarazzi instance
 * @param {object} config Configuration
 * @param {number} [config.timeout] Connection timeout in milliseconds (default: 10000)
 * @param {TestReporter} testReporter Test reporter
 *
 * @returns {object} Plugin
 */

//
// Imports
//
const tls = require("tls");
const { URL } = require("url");

//
// Constants
//
const DEFAULT_TIMEOUT = 10000;

// SSL_SESSION ASN.1: [15] EXPLICIT (constructed, context-specific) = 0xa0 | 15
const TAG_MAX_EARLY_DATA = 0xaf;

const TAG_SEQUENCE = 0x30;
const TAG_INTEGER = 0x02;

/**
 * Reads a DER length
 *
 * @param {Buffer} buf Buffer
 * @param {number} offset Offset of the length byte(s)
 *
 * @returns {number[]} [length, offset of the value]
 */
function readDerLength(buf, offset) {
    let len = buf[offset++];

    if (len & 0x80) {
        let numBytes = len & 0x7f;

        len = 0;

        while (numBytes--) {
            len = (len * 256) + buf[offset++];
        }
    }

    return [len, offset];
}

/**
 * Gets max_early_data from a DER-encoded OpenSSL SSL_SESSION
 *
 * @param {Buffer} der Session
 *
 * @returns {number|null} max_early_data (0 if not present), or null if unparseable
 */
function getMaxEarlyData(der) {
    if (!der || der.length < 2 || der[0] !== TAG_SEQUENCE) {
        return null;
    }

    let [seqLen, offset] = readDerLength(der, 1);
    let end = Math.min(der.length, offset + seqLen);

    // walk the top-level SEQUENCE members
    while (offset < end) {
        let tag = der[offset];
        let [len, valueOffset] = readDerLength(der, offset + 1);

        if (tag === TAG_MAX_EARLY_DATA) {
            if (der[valueOffset] !== TAG_INTEGER) {
                return null;
            }

            let [intLen, intOffset] = readDerLength(der, valueOffset + 1);
            let value = 0;

            for (let i = 0; i < intLen; i++) {
                value = (value * 256) + der[intOffset + i];
            }

            return value;
        }

        offset = valueOffset + len;
    }

    // not present
    return 0;
}

/**
 * Probes a host for 0-RTT support
 *
 * @param {string} host Hostname
 * @param {number} port Port
 * @param {number} timeout Timeout (ms)
 *
 * @returns {Promise<object>} { protocol, maxEarlyData, error }
 */
function probe(host, port, timeout) {
    return new Promise(resolve => {
        let done = false;
        let socket;

        const finish = (result) => {
            if (done) {
                return;
            }

            done = true;

            if (socket) {
                socket.destroy();
            }

            resolve(result);
        };

        try {
            socket = tls.connect({
                host,
                port,
                servername: host,
                minVersion: "TLSv1.3",
                ALPNProtocols: ["http/1.1"]
            }, () => {
                // some servers only send session tickets once there's application data
                socket.write(`HEAD / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
            });
        } catch (e) {
            finish({ error: e.message });
            return;
        }

        socket.setTimeout(timeout, () => finish({ error: "timed out waiting for a session ticket" }));

        socket.on("session", session => {
            finish({
                protocol: socket.getProtocol(),
                maxEarlyData: getMaxEarlyData(session)
            });
        });

        // drain any response
        socket.resume();

        socket.on("error", e => finish({ error: e.message }));

        socket.on("close", () => finish({ error: "connection closed without a session ticket" }));
    });
}

module.exports = function(puppetarazzi, config, testReporter) {
    config = config || {};
    config.timeout = config.timeout || DEFAULT_TIMEOUT;

    // cached probe results (Promises) by host:port
    const cache = {};

    // current probe
    let current = null;

    return {
        onLoading: function(page, pageDefinition, url, firstLoad, reload) {
            current = null;

            if (reload) {
                return;
            }

            let parsed;

            try {
                parsed = new URL(url);
            } catch (e) {
                return;
            }

            if (parsed.protocol !== "https:") {
                current = Promise.resolve({ error: "not HTTPS" });
                return;
            }

            const port = parsed.port ? parseInt(parsed.port, 10) : 443;
            const key = `${parsed.hostname}:${port}`;

            // probe in the background while the page loads
            if (!cache[key]) {
                cache[key] = probe(parsed.hostname, port, config.timeout);
            }

            current = cache[key];
        },
        onLoaded: async function(page, pageDefinition, url, firstLoad, reload) {
            if (reload || !current) {
                return;
            }

            const result = await current;
            let failure;

            if (result.error) {
                failure = result.error;
            } else if (result.maxEarlyData === null) {
                failure = "unable to parse the session ticket";
            } else if (!result.maxEarlyData) {
                failure = `${result.protocol} session ticket does not allow early data`;
            }

            testReporter.test("has 0-RTT", failure);
        }
    };
};

// exported for testing
module.exports.getMaxEarlyData = getMaxEarlyData;
module.exports.probe = probe;
