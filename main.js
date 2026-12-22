'use strict';

/**
 * tanitadc13c EP8280 - main entry point
 *
 * Usage:
 *   node main.js
 *
 */

const { loadConfig }  = require('../lib/config');
const Logger          = require('../lib/logger');
const JobQueue        = require('../lib/queue');
const { TanitaDC13C } = require('./TanitaDC13C');
const net             = require('net'); // Required to talk to the DS378 via TCP

const zeromq = require('zeromq');
const dealer = new zeromq.Dealer();

process.title = 'tanitadc13cjs';

async function main() {

  // - 1. Load config ----
  let config;
  let tempFile = { inputData: {}, outputData: {}, messages: [] };
  try { config = loadConfig(process.argv || 'config.json'); }
  catch (err) { process.stderr.write(`[FATAL] ${err.message}\n`); process.exit(1); }
  const endpoint = "tcp://" + config.socket.zeromqIp + ":" + config.socket.zeromqPort;

  // - 2. Logger ----
  const logger = new Logger({ 
                  logDir: config.log.logDir,
                  logName: config.log.logName, 
                  level: config.log.level ,
                  rotate: config.log.rotate,
                  maxBytes: config.log.maxBytes,
                  maxFiles: config.log.maxFiles,
                  console: config.log.console });
  logger.info('TANITA DC13C driver starting...');

  // Queue definition
  const queue = new JobQueue({ concurrency: 1, retryDelay:0, timeout: 5000 });

  // Listen to events
  queue.on('job:added', (job) => {
  logger.debug(`a Job added: ${job.id} (${job.type})`);
  });
  queue.on('job:start', (job) => {
  logger.debug(`p Processing: ${job.id} (attempt ${job.attempts})`);
  });
  queue.on('job:completed', (job, result) => {
  logger.debug(`c Completed: ${job.id} - Result: ${result}`);
  });
  queue.on('job:failed', (job, error) => {
  logger.debug(`x Failed: ${job.id} - ${error.message}`);
  });
  queue.on('job:retry', (job) => {
  logger.debug(`r Retrying: ${job.id} (attempt ${job.attempts})`);
  });
  queue.process('zeromqSendMessage', 
    // Your async work here
    async (data) => {
      await new Promise((resolve, reject) => {
        // Call the async operation and resolve/reject when it finishes
        dealer.send(data.message)
          .then(() => { // success -> resolve the outer promise
            logger.debug( ` < Sent message ${data.message}`)
            return resolve();
          })        
          .catch(reject);         // error   -> reject  the outer promise
      });
      return `Sent message ${data.message}`;
    }
  );
  // end queue definitions

  // --- Relay Configuration ---
  const cr = '\r\n';
  const relayOn = 'sr ' + config.socket.relay + ' on';
  const relayOff = 'sr ' + config.socket.relay + ' off';
  let isPowerCycling = false; // Prevents overlapping power cycles

  const cmdRelayOn = (gap = 0) => {
    if (isPowerCycling) return; 
    isPowerCycling = true;

    // --- MAP THESE TO YOUR ACTUAL CONFIG VARIABLE NAMES ---
    const ds378_ip = config.socket.relayIp;     // <-- Change this if your config uses a different name (e.g., config.ip)
    const ds378_port = config.socket.relayPort; // <-- Change this if your config uses a different name (e.g., config.port)

    // 1. SAFETY CHECK: Prevent crash if config is missing
    if (!ds378_ip || !ds378_port) {
      logger.error(`Cannot power cycle scale: Relay IP or Port is missing from config! (IP: ${ds378_ip}, Port: ${ds378_port})`);
      isPowerCycling = false;
      return;
    }
    
    logger.warn(`HARDWARE FREEZE DETECTED: Power cycling Tanita via DS378 at ${ds378_ip}:${ds378_port}...`);

    const client = new net.Socket();

    // 2. CONNECT USING THE VALIDATED VARIABLES
    client.connect(ds378_port, ds378_ip, () => {
      logger.info(`Connected to DS378 relay.`);

      // 1. TURN OFF
      client.write(relayOff + cr, (err) => {
        if (err) logger.error(`Relay OFF error: ${err.message}`);
        else logger.info('relay_status: 0 (Scale Powered OFF)');
      });

      // 2. WAIT AND TURN ON
      setTimeout(() => {
        client.write(relayOn + cr, (err) => {
          if (err) logger.error(`Relay ON error: ${err.message}`);
          else logger.info('relay_status: 1 (Scale Powered ON)');
        });

        // 3. WAIT FOR SCALE BOOT AND DISCONNECT
        setTimeout(() => {
          logger.info('Power cycle complete. Closing relay connection.');
          client.destroy(); // Safely close the TCP socket
          isPowerCycling = false; // Release the lock
        }, 5000); // 5 seconds for the Tanita to fully boot

      }, config.socket.delayRelay + gap);
    });

    // Handle connection errors gracefully so the app doesn't crash
    client.on('error', (err) => {
      logger.error(`DS378 Connection Error: ${err.message}`);
      client.destroy();
      isPowerCycling = false; // Release lock so it can try again later
    });

    // Failsafe timeout just in case the relay board goes completely offline
    client.setTimeout(10000);
    client.on('timeout', () => {
      logger.error('DS378 Connection Timed Out.');
      client.destroy();
      isPowerCycling = false;
    });
  };
  // - 2. Open tanitadc13c ----
  
  const tanitadc13c = new TanitaDC13C ( config.port.path, config.port.baudRate, config.timeoutStepOn, config.timeoutImpedance, config.timeoutSerialPort, config.timeout, logger, emitMessage, tempFile )
  initZmq();
  
  try { 
    await tanitadc13c.open(); 
    // Only check status if the port successfully opened
    await tanitadc13c.checkStatus();
  } catch (err) {
    // Log the error, but DO NOT exit. Let the ZMQ server keep running!
    logger.error(`Startup connection failed (Scale likely powered off): ${err.message}`);
  }

  // dealer zeroMq listener msg from POD
  async function listenZmq() {
    for await (const [msg] of dealer) {
      try {
        const message = JSON.parse(msg.toString());

        logger.info(` > zmq received: ${message.inputData.cmd}`);

        if (!message.inputData || !message.inputData.cmd) return;

        switch (message.inputData.cmd) {
          case "measureStart":
            logger.debug(`inputData: ${message.inputData}`)
            await tanitadc13c.measureStart(message.inputData);
            break;
          case "measureBW":
            await tanitadc13c.measureBW();
            break;
          case "measureBI":
            await tanitadc13c.measureBI();
            break;
          case "measureStop":
            await tanitadc13c.measureStop();
            break;
          case "standby":
            await tanitadc13c.standbyMachine();
            break;
          case "reset":
            await tanitadc13c.resetMachine();
            break;
          default:
            emitMessage({outputData: { error: `Missing or invalid command: ${message.inputData.cmd}` }});
            break;
        }
      } catch (error) {
        logger.error(` > zmq error: ${error.message}`);
        emitMessage({ outputData:{
          message:"error",
          errorCode: error.cause
        }})
      }
    }
  }

  // dealer zeroMq bind
  async function initZmq() {
    try {
      await dealer.bind(endpoint);
      logger.info(`ZeroMQ bind on endpoint: ${endpoint}`);
      listenZmq(); 
    } catch (error) {
      logger.error(`ZeroMQ socket problem: ${error}`);
    }
  }

  /**
   * emitMessage
   * @param {*} payload 
   * sends payload to: 
   * 1) POD (via zeroMq queue)
   * output flow unified
   */
  function emitMessage(payload) {  
    // 1. Only power cycle if the hardware explicitly requested it!
    if (payload.requiresPowerCycle) {
      cmdRelayOn(0);
    }
    
    // Clean up the hidden flag so the React SPA never sees it
    delete payload.requiresPowerCycle;

    // 2. Send the clean message to the SPA as normal
    zeromqSendMessage(JSON.stringify(payload));
    logger.info(` < zmq sent: ${JSON.stringify(payload)}`);
  }

  /**
   * zeromqSendMessage
   * @param {*} msg 
   */
  function zeromqSendMessage(msg) {  
    // Add jobs
    queue.add('zeromqSendMessage', { message: msg } );
  }

  // - Graceful shutdown ----
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.warn(`Received ${signal} ? shutting down...`);
    try { await tanitadc13c.close(); } catch (_) {}
    logger.close();
    process.exit(signal === 'error' ? 1 : 0);
  }
  process.on('SIGINT',           () => shutdown('SIGINT'));
  process.on('SIGTERM',          () => shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => { logger.error(err.stack); shutdown('error'); });
}

main();
