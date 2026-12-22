'use strict';

const { SerialPort } = require('serialport');
const { DelimiterParser } = require('@serialport/parser-delimiter');

// -----------------------------------------------------------------------------
// Errors definition
// -----------------------------------------------------------------------------

const E_TempJson            = 1;
const E_NoDeviceFound       = 2;
const E_GenericOnDevice     = 3;
const E_CKError             = 4;
const E_GenericOnPlugin     = 5;
const E_Timeout             = 6;
const E_NoData              = 7;
const E_NoStep              = 206;
const E_Communication       = 210;
const E_Measurement         = 220;
const E_Platform            = 230;
const E_PlatformNotDetected = 240;
const E_DataSent            = 250;

let arrayMap = [
  [E_TempJson,            "Error on temp.json file"],
  [E_NoDeviceFound,       "No device Found"],
  [E_GenericOnDevice,     "Generic Error on device"],
  [E_CKError,             "CK Error"],
  [E_GenericOnPlugin,     "Generic Error on plugin"],
  [E_Timeout,             "Timeout, check if the device is connected and retry"],
  [E_NoData,              "No data or invalid data"],
  [E_NoStep,              "Timeout. Nobody Step-On on the platform"],
  [E_Communication,       "Communication Error. Disconnect and reconnect the USB cable of the footrest"],
  [E_Measurement,         "Measurement Error, restart the procedure"],
  [E_Platform,            "Error on the platform. Verify that is on ON and try again"],
  [E_PlatformNotDetected, "Platform not detected / connected. Check the footrest connection an try again"],
  [E_DataSent,            "An error was detected in the data sent. Enter the data correctly an try again"]
];

// -----------------------------------------------------------------------------
// Machine's states definition
// -----------------------------------------------------------------------------

const STATES = {
  INIT: "S0",
  PREPARE_SETUP: "S1",
  SETUP_COMPLETED: "S2",
  DETECT_NON_CONTACT: "SC",
  SETTING_ZERO_POINT: "S3",
  MEASURING_WEIGHT: "S4",
  MEASURING_BI: "S6",
  DETECT_CONTACT: "SD",
  MEASURING_50KHZ: "S8",
  MEASURING_6_25KHZ: "S8",
  OUTPUTTING_DATA: "SB",
  DETECTING_STEP_OFF: "S7",
  INTERNAL_ERROR: "E0",
  OVERLOAD_ERROR: "E1",
  IMPEDANCE_ERROR: "E2",
  ZERO_POINT_ERROR: "E3",
  MEASURE_WITHOUT_DATA_ERROR: "E4",
  NO_ZERO_POINT_ERROR: "E5",
  DATA_SET_PARAM_ERROR: "E6",
  FAT_PERC_ERROR: "E7",
  PARAMETER_FORMAT_ERROR: "EA",
  RECOVERY_STATE_ERROR: "EB",
  COMPLETED_SET_ZERO_POINT: "z1",
};

// -----------------------------------------------------------------------------
// Machine's commands definition
// -----------------------------------------------------------------------------

const COMMANDS = {
  CHECK_STATUS: "S?",
  PC_TO_NOPC: "M0",
  NOPC_TO_PC: "M1",
  CHECK_VERSION: "W?",
  CHECK_SPECS: "s?",
  INPUT_TARE: "D0",
  INPUT_GENDER: "D1",
  INPUT_BODY_TYPE: "D2",
  INPUT_HEIGHT: "D3",
  INPUT_AGE: "D4",
  INPUT_ID: "D5",
  INPUT_TARGET_FAT: "D6",
  CHECK_INFO_INPUT: "D?",
  MEASURE_BODY_COMPOSITION: "G0",
  MEASURE_PROGRESS: "Wn",
  MEASURE_WEIGHT: "F0",
  MEASURE_IMPEDANCE_50KHZ: "F5",
  MEASURE_IMPEDANCE_6_25KHZ: "F6",
  CALCULATION_AND_OUTPUT: "FC",
  CHECK_STEP_OFF: "F2",
  RESET: "Q",
  STANDBY: "q",
};

// -----------------------------------------------------------------------------
// TanitaDC13C class
// -----------------------------------------------------------------------------

class TanitaDC13C {
  constructor(
    portPath,
    baudRate = 9600,
    timeoutStepOn = 10000,
    timeoutImpedance = 15000,
    timeoutSerialPort = 5000,
    timeout = 150000,
    logger,
    emitMessage,
    tempFile = { inputData: {}, outputData: {}, messages: [] }
  ) {
    this.portPath = portPath;
    this.baudRate = baudRate;
    this.logger = logger;
    this.port = null;
    this.timeoutStepOn = timeoutStepOn;
    this.timeoutSerialPort = timeoutSerialPort;
    this.timeoutImpedance = timeoutImpedance;
    this.pollingInterval = null;
    this._rxBuf = Buffer.alloc(0);
    this._txChain = Promise.resolve();
    this.enabled = false;
    this.result = null;
    this.currentState = "undefined";
    this.pendingResolve = null;
    this.pendingReject = null;
    this.pendingTimeout = null;
    this.stepOnTimeout = null;
    this.impedanceTimeout = null;
    this.sessionTimer = null;
    this.measureStarted = false;
    this.isResetting = false;
    this.lastImpedanceCode = null;
    this.sameImpedanceCounter = 0;
    this.terminator = "\r\n";
    this.timeout = timeout;
    this.emitMessage = emitMessage;
    this.tempFile = tempFile;
    this.previousWeight = 0;
    this.errorMap = new Map(arrayMap);

    this.tanita = this._createMachine({
      initialState: 'undefined',
      undefined: {
        actions: {
          onEnter() { this.logger.debug('undefined: onEnter'); },
          onExit() { this.logger.debug('undefined: onExit'); },
        },
        transitions: {
          [COMMANDS.RESET]: {
            target: STATES.INIT,
            async action() {
              this.logger.info('going to S0 with transition Q (No response expected)');
              if (this.port?.isOpen) {
                // Write directly to the port without starting the timeout timer
                this.port.write(COMMANDS.RESET + this.terminator, (err) => {
                  if (err) this.logger.error(`Reset write error: ${err.message}`);
                });
              }
            }
          },
          [COMMANDS.STANDBY]: {
            target: STATES.PREPARE_SETUP, // 'q' safely returns the hardware to Status 1
            async action() {
              this.logger.info('going to S1 with transition q');
              if (this.port?.isOpen) {
                this.port.write(COMMANDS.STANDBY + this.terminator, (err) => {
                  if (err) this.logger.error(`Standby write error: ${err.message}`);
                });
              }
            }
          },
        },
      },
      [STATES.INIT]: {
        actions: {
          onEnter() { this.logger.info('S0: onEnter'); },
          onExit() { this.logger.info('S0: onExit'); },
        },
        transitions: {
          [COMMANDS.NOPC_TO_PC]: {
            target: STATES.PREPARE_SETUP,
            async action() {
              this.logger.info('going to S1 with transition M1');
              try {
                const msg = await this._sendAndReceive(COMMANDS.NOPC_TO_PC, '');
                await this._checkResponse(msg);
              } catch (e) {
                this._clear(true);
                this._emitError(new Error(this.errorMap.get(E_Communication), { cause: E_Communication }));
                return false;
              }
            }
          },
        },
      },
      [STATES.PREPARE_SETUP]: {
        actions: {
          async onEnter() {
            this.logger.info('S1: onEnter');
            await this._sendParameters(this.tempFile.inputData);
          },
          onExit() { this.logger.info('S1: onExit'); },
        },
        transitions: {
          [STATES.SETUP_COMPLETED]: {
            target: STATES.SETUP_COMPLETED,
            action() { this.logger.info('going to S2'); }
          },
        },
      },
      [STATES.SETUP_COMPLETED]: {
        actions: {
          onEnter() { this.logger.info('S2: onEnter'); },
          onExit() { this.logger.info('S2: onExit'); },
        },
        transitions: {
          [COMMANDS.MEASURE_WEIGHT]: {
            target: STATES.SETTING_ZERO_POINT,
            async action() {
              try {
                const msg = await this._sendAndReceive(COMMANDS.MEASURE_WEIGHT, '');
                await this._checkResponse(msg);
              } catch (e) {
                if (e?.cause !== E_Timeout) {
                  this._clear(true);
                  this._emitError(new Error(this.errorMap.get(E_Communication), { cause: E_Communication }));
                }
                return false;
              }
            }
          },
          [COMMANDS.MEASURE_BODY_COMPOSITION]: {
            target: STATES.SETTING_ZERO_POINT,
            async action() {
              try {
                const msg = await this._sendAndReceive(COMMANDS.MEASURE_BODY_COMPOSITION, '');
                await this._checkResponse(msg);
              } catch (e) {
                this.logger.error(e.message);
                return false;
              }
            }
          },
          [COMMANDS.RESET]: {
            target: STATES.INIT,
            action() {
              this.logger.info('going to S0 with transition Q (No response expected)');
              if (this.port?.isOpen) {
                // Write directly to the port without starting the timeout timer
                this.port.write(COMMANDS.RESET + this.terminator, (err) => {
                  if (err) this.logger.error(`Reset write error: ${err.message}`);
                });
              }
            }
          },
        }
      },
      [STATES.SETTING_ZERO_POINT]: {
        actions: {
          onEnter() { this.logger.info('S3: onEnter'); },
          onExit() { this.logger.info('S3: onExit'); },
        },
        transitions: {
          [STATES.MEASURING_WEIGHT]: {
            target: STATES.MEASURING_WEIGHT,
            action() { }
          }
        }
      },
      [STATES.MEASURING_WEIGHT]: {
        actions: {
          onEnter() {
            this.logger.info('S4: onEnter');
            this.emitMessage({ outputData: { message: "step_on" } });

            let attempt = 1; // Track how many times we've waited

            const startTimer = () => {
              this.stepOnTimeout = setTimeout(() => {
                if (!this.measureStarted) return;

                if (attempt === 1) {
                  // FIRST TIMEOUT: Give the user a warning nudge
                  attempt++;
                  this.logger.info("First step-on timeout reached. Nudging user...");
                  this.emitMessage({ outputData: { message: "step_on_retry" } });
                  startTimer(); // Restart the clock for the final chance
                } else {
                  // SECOND TIMEOUT: User is definitely gone, abort session
                  this.logger.error("Second step-on timeout reached. Aborting.");
                  this._emitError(new Error(this.errorMap.get(E_NoStep), { cause: E_NoStep }));
                  // Use the graceful standby to safely send 'q' and return to S1
                  this.standbyMachine();
                }
              }, this.timeoutStepOn); // Uses the timeout passed during initialization
            };
            startTimer();
          },
          onExit() {
            this.logger.info('S4: onExit');
            if (this.stepOnTimeout) {
              clearTimeout(this.stepOnTimeout);
              this.stepOnTimeout = null;
            }
          },
        },
        transitions: {
          [STATES.DETECT_CONTACT]: {
            target: STATES.DETECT_CONTACT,
            action() { }
          }
        }
      },
      [STATES.DETECT_CONTACT]: {
        actions: {
          onEnter() { this.logger.info('SD: onEnter'); },
          onExit() { this.logger.info('SD: onExit'); },
        },
        transitions: {
          [COMMANDS.MEASURE_IMPEDANCE_50KHZ]: {
            target: STATES.MEASURING_BI,
            async action() {
              this.emitMessage({ outputData: { message: "BI_50KHZ" } });
              try {
                const msg = await this._sendAndReceive(COMMANDS.MEASURE_IMPEDANCE_50KHZ, '');
                await this._checkResponse(msg);
              } catch (e) {
                this.logger.error(e.message);
                return false;
              }
            }
          }
        },
      },
      [STATES.MEASURING_BI]: {
        actions: {
          onEnter() {
            this.logger.info('S6: onEnter');
            this.emitMessage({ outputData: { message: "grip_on" } });

            // Start absolute timeout for the impedance phase
            this.impedanceTimeout = setTimeout(() => {
              this.logger.error("Impedance measurement timed out. Aborting session.");
              this.emitMessage({ outputData: { message: "impedance_error", code: 271 } });
              this.standbyMachine();
            }, this.timeoutImpedance);
          },
          onExit() {
            this.logger.info('S6: onExit');
            if (this.impedanceTimeout) {
              clearTimeout(this.impedanceTimeout);
              this.impedanceTimeout = null;
            }
          },
        },
        transitions: {
          [COMMANDS.MEASURE_IMPEDANCE_6_25KHZ]: {
            target: STATES.OUTPUTTING_DATA,
            async action() {
              this.emitMessage({ outputData: { message: "BI_6_25KHZ" } });
              try {
                const msg = await this._sendAndReceive(COMMANDS.MEASURE_IMPEDANCE_6_25KHZ, '');
                await this._checkResponse(msg);
              } catch (e) {
                this.logger.error(e.message);
                return false;
              }
            }
          }
        }
      },
      [STATES.OUTPUTTING_DATA]: {
        actions: {
          onEnter() { this.logger.info('SB: onEnter'); },
          onExit() {
            this.measureStarted = false;
            this.logger.info('SB: onExit');
            this.emitMessage({ outputData: { message: "BI_measure_completed" } });
          },
        },
        transitions: {
          [COMMANDS.CHECK_STEP_OFF]: {
            target: STATES.DETECTING_STEP_OFF,
            action() { }
          }
        }
      },
      [STATES.DETECTING_STEP_OFF]: {
        actions: {
          onEnter() { this.logger.info('S7: onEnter'); },
          onExit() { this.logger.info('S7: onExit'); },
        },
        transitions: {
          [STATES.INIT]: {
            target: STATES.INIT,
            action() { }
          }
        }
      }
    }, this);
  }

  _sleep(secs) {
    return new Promise((resolve) => {
      setTimeout(resolve, secs * 1000); // Convert seconds to milliseconds
    });
  }

  _createMachine(stateMachineDefinition, context) {
    const machine = {
      value: stateMachineDefinition.initialState,
      async transition(currentState, event) {
        const currentStateDefinition = stateMachineDefinition[currentState];
        const destinationTransition = currentStateDefinition?.transitions?.[event];
        if (!destinationTransition) {
          context.logger.warn(`Ignored invalid transition: ${currentState} -> ${event}`);
          return currentState;
        }

        const destinationState = destinationTransition.target;
        const destinationStateDefinition = stateMachineDefinition[destinationState];

        const ok = await destinationTransition.action.call(context);
        if (ok === false) {
          return machine.value;
        }

        await currentStateDefinition.actions.onExit.call(context);
        machine.value = destinationState;
        context.currentState = destinationState;
        await destinationStateDefinition.actions.onEnter.call(context);

        return machine.value;
      },
    };
    return machine;
  }

  // -- Open serial port -------------------------------------------------------

  async open() {
    return new Promise((resolve, reject) => {
      this.port = new SerialPort({
        path: this.portPath,
        baudRate: this.baudRate,
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
        autoOpen: true,
      }, (err) => {
        if (err) {
          this.currentState = "undefined";
          this.tanita.value = "undefined";
          this._clear();
          return reject(new Error(`Cannot open ${this.portPath}: ${err.message}`));
        }
        this.logger.info(` ? Serial port opened: ${this.portPath} @ ${this.baudRate} bps`);
        resolve();
      });

      const parser = this.port.pipe(new DelimiterParser({ delimiter: this.terminator }));
      parser.on('data', (chunk) => this._onData(chunk));
      this.port.on('error', (err) => this.logger.error(`Serial error: ${err.message}`));
      this.port.on('close', () => this.logger.warn(`Serial port closed: ${this.portPath}`));
    });
  }

  // -- Close serial port ------------------------------------------------------

  async close() {
    return new Promise((resolve) => {
      if (this.port?.isOpen) {
        this.logger.info(` ? Serial port closed`);
        this.port.close(() => resolve());
      } else {
        resolve();
      }
    });
  }

  // -- Internal data handler --------------------------------------------------

  _onData(chunk) {
    this._rxBuf = Buffer.concat([this._rxBuf, chunk]);
    this._parseResponse(this._rxBuf);
  }

  // -- Internal error handler -------------------------------------------------

  _emitError(err, requiresPowerCycle = false) {
    this.logger.error(` > zmq error: ${err.message}`);
    this.emitMessage({
      outputData: {
        message: "error",
        errorCode: err.cause
      },
      requiresPowerCycle: requiresPowerCycle // Hidden flag for main.js
    });
  }

  // -- Session Watchdog -------------------------------------------------------

  _startSessionWatchdog() {
    this._stopSessionWatchdog();

    this.sessionTimer = setTimeout(() => {
      this.logger.warn("General session timeout reached. User likely abandoned the scale.");
      this.emitMessage({ outputData: { message: "error", errorCode: E_Timeout } });
      // Safely send standby 'q' to clear the scale and reset to S1 or S0
      this.standbyMachine();
    }, this.timeout);
  }

  _stopSessionWatchdog() {
    if (this.sessionTimer) {
      clearTimeout(this.sessionTimer);
      this.sessionTimer = null;
    }
  }

  // -- Clear dependencies -----------------------------------------------------

  _clear(reset = false) {
    if (this.pendingTimeout) {
      clearTimeout(this.pendingTimeout);
      this.pendingTimeout = null;
    }

    // Settle any in-flight command so _txChain never deadlocks
    if (this.pendingReject) {
      const reject = this.pendingReject;
      this.pendingResolve = null;
      this.pendingReject = null;
      reject(new Error('Serial command aborted by _clear()'));
    } else {
      this.pendingResolve = null;
      this.pendingReject = null;
    }

    if (this.stepOnTimeout) {
      clearTimeout(this.stepOnTimeout);
      this.stepOnTimeout = null;
    }

    if (this.impedanceTimeout) {
      clearTimeout(this.impedanceTimeout);
      this.impedanceTimeout = null;
    }

    this._stopSessionWatchdog();

    this.measureStarted = false;
    this._rxBuf = Buffer.alloc(0);
    this.lastImpedanceCode = null;
    this.sameImpedanceCounter = 0;
    this.previousWeight = 0;

    // -- Reset device
    if (reset) {
      this.currentState = "undefined";
      this.tanita.value = "undefined";
      this.tanita.transition("undefined", COMMANDS.RESET).catch((err) => {
        this.logger.error(`Reset transition error: ${err.message}`);
      });
    }

    if (this.port?.isOpen) {
      this.port.flush(() => {
        this.logger.info('? Serial port flush');
      });

      this.port.drain(() => {
        this.logger.info('? Serial port drain');
      });
    }
  }

  /**
   * Parse response frame.
   */
  _parseResponse(buf) {
    const message = buf.toString().trim();
    this._rxBuf = Buffer.alloc(0);

    // Ignore completely empty ghost lines
    if (!message) {
      return;
    }

    if (this.enabled) {
      this.logger.debug(` buffer: ${message}`);
      this.result = { output: message };
    }

    if (this.pendingResolve) {
      clearTimeout(this.pendingTimeout);
      const resolve = this.pendingResolve;
      this.pendingResolve = null;
      this.pendingReject = null;
      this.pendingTimeout = null;

      resolve(message);
      return;
    }

    this._checkResponse(message).catch((err) => {
      this.logger.error(`Unhandled response error for "${message}": ${err.message}`);
    });
  }

  async _calculateTare(data) {
    let tare = 0;
    if (data.clothing === "lightClothing") {
      tare = 0.5;
    } else if (data.clothing === "normalClothing") {
      tare = 1;
    } else {
      tare = 1.3;
    }

    if (data.shoes === "runningShoes") {
      tare += 0.3;
    } else if (data.shoes === "sneakers") {
      tare += 0.6;
    } else if (data.shoes === "leatherShoes") {
      tare += 1;
    } else {
      tare += 2.5;
    }
    const returnTare = tare.toFixed(1);
    this.logger.debug(`calculated tare: ${returnTare}`);
    return returnTare.length === 3 ? "0" + returnTare : returnTare;
  }

  _convertGender(data) {
    if (data.genre === "male") return "1";
    if (data.genre === "female") return "2";
    return null;
  }

  _convertBodyType(data) {
    if (data.bodyType === "normal") return "0";
    if (data.bodyType === "athletic") return "2";
    return null;
  }

  _convertHeight(data) {
    return parseFloat(data.height).toFixed(1);
  }

  _algoritmoMassaMagra(boneMass, muscleMass, weight) {
    const massaMagra = parseFloat(boneMass) + parseFloat(muscleMass);
    const peso = parseFloat(weight);
    const perc = (massaMagra / peso) * 100;
    return parseInt(perc, 10);
  }

  _bCScoreAlgorithm(age, metabolicAge) {
    age = parseFloat(age);
    metabolicAge = parseFloat(metabolicAge);
    if (!age || Number.isNaN(metabolicAge)) return "0";

    const ret = parseInt(70 - ((metabolicAge - age) / age) * 100, 10);
    return Math.max(0, Math.min(100, ret)).toString();
  }

  _stringToJSON(inputString) {
    const parts = inputString.split(",");
    const result = {};

    for (let i = 0; i < parts.length; i += 2) {
      const key = parts[i];
      const value = parts[i + 1];
      result[key] = value;
    }

    return JSON.stringify(result);
  }

  _inputError(data) {
    if (!data?.inputData) return true;
    const { age, bodyType, genre, height, clothingWeight, clothing, shoes } = data.inputData;
    if (!age || !bodyType || !genre || !height) return true;
    if (!clothingWeight) {
      if (!clothing || !shoes) return true;
    }
    return false;
  }

  // Send command to device (serialized through _txChain)
  _sendAndReceive(cmd, msg = '') {
    const execute = () => new Promise((resolve, reject) => {
      if (!this.port || !this.port.isOpen) {
        return reject(new Error(this.errorMap.get(E_PlatformNotDetected), { cause: E_PlatformNotDetected }));
      }

      const messageToSend = cmd + msg + this.terminator;
      this.logger.debug(`-> ${messageToSend}`);

      this.pendingResolve = resolve;
      this.pendingReject = reject;

      this.port.write(messageToSend, (err) => {
        if (err) {
          clearTimeout(this.pendingTimeout);
          this.pendingResolve = null;
          this.pendingReject = null;
          this.pendingTimeout = null;
          reject(err);
        }
      });

      this.pendingTimeout = setTimeout(() => {
        const activeReject = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        this.pendingTimeout = null;

        if (activeReject) {
          activeReject(new Error(this.errorMap.get(E_Timeout), { cause: E_Timeout }));
        }

        if (this.currentState !== STATES.INIT && this.currentState !== "undefined") {
          this._clear(true);
          // Pass TRUE to trigger the physical relay
          this._emitError(new Error(this.errorMap.get(E_Timeout), { cause: E_Timeout }), true);
        }
      }, this.timeoutSerialPort);
    });

    const next = this._txChain.then(execute, execute);
    this._txChain = next.catch(() => {});
    return next;
  }

  async _sendParameters(data) {
    if (this._inputError({ inputData: data })) {
      this._emitError(new Error(this.errorMap.get(E_DataSent), { cause: E_DataSent }));
      this._clear(true);
      return;
    }

    const gender = this._convertGender(data);
    const bodyType = this._convertBodyType(data);
    if (!gender || !bodyType) {
      this._emitError(new Error(this.errorMap.get(E_NoData), { cause: E_NoData }));
      this._clear(true);
      return;
    }

    this.logger.info("Preparing Setup");
    try {
      await this._checkResponse(await this._sendAndReceive(COMMANDS.INPUT_TARE, await this._calculateTare(data)));
      await this._checkResponse(await this._sendAndReceive(COMMANDS.INPUT_GENDER, gender));
      await this._checkResponse(await this._sendAndReceive(COMMANDS.INPUT_BODY_TYPE, bodyType));
      await this._checkResponse(await this._sendAndReceive(COMMANDS.INPUT_HEIGHT, this._convertHeight(data)));
      await this._checkResponse(await this._sendAndReceive(COMMANDS.INPUT_AGE, data.age));
      await this._checkResponse(await this._sendAndReceive(COMMANDS.INPUT_ID, '"0000000000000001"'));
      await this._checkResponse(await this._sendAndReceive(COMMANDS.INPUT_TARGET_FAT, '20'));
      await this._checkResponse(await this._sendAndReceive(COMMANDS.CHECK_INFO_INPUT, ""));
    } catch (e) {
      this.logger.error(`Setup sequence aborted: ${e.message}`);
    }
  }

  async _checkResponse(data) {
    let commandEcho = [];
    if (data && data.length > 1) {
      commandEcho = data.split(",");
      if (
        data.startsWith("D0,Pt")
        && data.includes("D1,GE")
        && data.includes("D2,Bt")
        && (data.includes("D3,Hm") || data.includes("D3,Hi"))
        && data.includes("D4,AG")
        && data.includes("D5,ID")
        && data.includes("D6,gF")
      ) {
        // Echos:
        // [0] - D?
        // [1] - D0 - Tare
        // [2] - D1 - Gender
        // [3] - D2 - Body type
        // [4] - D3 - Height
        // [5] - D4 - Age
        // [6] - D5 - ID
        // [7] - D6 - Fat %
        // Response template : D0,Pt,<D0>,D1,GE,<D1>,D2,Bt,<D2>,D3,Hm/Hi,<D3>,D4,AG,<D4>,D5,ID,<D5>,D6,gF,<D6>
        this.currentState = await this.tanita.transition(STATES.PREPARE_SETUP, STATES.SETUP_COMPLETED);
        this.emitMessage({ outputData: { message: "setup_completed" } });
        this.logger.info(`D? response : ${data}`);
        return;
      }
    } else {
      commandEcho[0] = data;
    }

    const isUnsetState = !this.measureStarted && (!this.currentState || this.currentState === "undefined");

    switch (commandEcho[0]) {
      case '@':
        try {
        // Mode switch                   :  
        // Measure body composition      : S9 
        // Measure weight                : S3 & Start measuring weight
        // Measure impedance (50kHz)     : S5 
        // Measure impedance (6.25kHz)   : S6
        // Check step off platform       : S9
          const statusMsg = await this._sendAndReceive(COMMANDS.CHECK_STATUS, "");
          await this._checkResponse(statusMsg);
        } catch (e) {
          this.logger.error(`Status check after '@' failed: ${e.message}`);
        }
        return;
      case COMMANDS.INPUT_TARE:
        this.logger.info(`tare input : ${commandEcho[2]}`);
        return;
      case COMMANDS.INPUT_GENDER:
        this.logger.info(`gender input : ${commandEcho[2]}`);
        return;
      case COMMANDS.INPUT_BODY_TYPE:
        this.logger.info(`bt input : ${commandEcho[2]}`);
        return;
      case COMMANDS.INPUT_HEIGHT:
        this.logger.info(`height input : ${commandEcho[2]}`);
        return;
      case COMMANDS.INPUT_AGE:
        this.logger.info(`age input : ${commandEcho[2]}`);
        return;
      case COMMANDS.MEASURE_PROGRESS: {
        const liveWeight = parseFloat(commandEcho[1]);

        // Only fire step_on_retry if user actually stepped off (< 5kg) after weight was present (> 10kg)
        if (this.previousWeight > 10.0 && liveWeight < 5.0) {
          this.emitMessage({ outputData: { message: "step_on_retry" } });
        } else if (liveWeight > 5.0) { // Only trigger if the weight jumps above 5kg to ignore the -0.8 tare
          if (this.stepOnTimeout) {
            clearTimeout(this.stepOnTimeout);
            this.stepOnTimeout = null;
            this.logger.info("Weight detected (Wn). Step-on timer safely cancelled.");
          }
          // Tell the UI that a person is on the scale and it is calculating
          // commandEcho[1] contains the live weight number
          this.emitMessage({
            outputData: {
              message: "measurement_in_progress",
              liveWeight: commandEcho[1]
            }
          });
        }
        this.previousWeight = liveWeight;
        return;
      }
      case COMMANDS.MEASURE_WEIGHT:
        if (this.stepOnTimeout) {
          clearTimeout(this.stepOnTimeout);
          this.stepOnTimeout = null;
        }
        this.previousWeight = 0;
        this.logger.info('weight measure completed');
        this.emitMessage({ outputData: { message: "BW_measure_completed" } });
        this.currentState = await this.tanita.transition(this.currentState, STATES.DETECT_CONTACT);
        return;
      case STATES.ZERO_POINT_ERROR:
        this.emitMessage({ outputData: { message: "zero_point_error", code: 260 } });
        return;
      case STATES.COMPLETED_SET_ZERO_POINT:
        this.emitMessage({ outputData: { message: "zero_point_ok" } });
        this.currentState = await this.tanita.transition(STATES.SETTING_ZERO_POINT, STATES.MEASURING_WEIGHT);
        return;
      case COMMANDS.MEASURE_IMPEDANCE_50KHZ:
        this.logger.info("Impedance 50KHZ");
        this.currentState = await this.tanita.transition(STATES.MEASURING_BI, COMMANDS.MEASURE_IMPEDANCE_6_25KHZ);
        return;
      case COMMANDS.MEASURE_IMPEDANCE_6_25KHZ:
        this.logger.info("Impedance 6_25KHZ");
        try {
          const fcRes = await this._sendAndReceive(COMMANDS.CALCULATION_AND_OUTPUT, '');
          await this._checkResponse(fcRes);
        } catch (e) {
          this.logger.error(`Calculation/output (FC) failed: ${e.message}`);
        }
        return;
      case STATES.INIT:
        this.currentState = STATES.INIT;
        this.tanita.value = STATES.INIT;
        return;
      case STATES.PREPARE_SETUP:
        if (isUnsetState) {
          this._clear();
          this.currentState = await this.tanita.transition("undefined", COMMANDS.RESET);
          await this._sleep(2);
        } else {
          this.currentState = STATES.PREPARE_SETUP;
          this.tanita.value = STATES.PREPARE_SETUP;
        }
        return;
      case STATES.SETUP_COMPLETED:
        this.currentState = STATES.SETUP_COMPLETED;
        this.tanita.value = STATES.SETUP_COMPLETED;
        return;
      case STATES.DETECT_NON_CONTACT:
        return;
      case STATES.SETTING_ZERO_POINT:
        this.currentState = STATES.SETTING_ZERO_POINT;
        this.tanita.value = STATES.SETTING_ZERO_POINT;
        return;
      case STATES.MEASURING_WEIGHT:
        this.currentState = await this.tanita.transition(STATES.SETTING_ZERO_POINT, STATES.MEASURING_WEIGHT);
        return;
      case STATES.MEASURING_BI:
        return;
      case STATES.DETECT_CONTACT:
        this.logger.info("Starting impedance");
        this.currentState = STATES.DETECT_CONTACT;
        this.tanita.value = STATES.DETECT_CONTACT;
        return;
      case STATES.OUTPUTTING_DATA:
        this.logger.info("Outputting data");
        return;
      case "I56":
      case "I55":
      case "I54":
      case "I53":
      case "I52":
      case "I51":
      case "I50":
      case "I66":
      case "I65":
      case "I64":
      case "I63":
      case "I62":
      case "I61":
      case "I60":
        if (data === this.lastImpedanceCode) {
          this.sameImpedanceCounter++;
          if (this.sameImpedanceCounter === 20) {
            this.logger.warn("Impedance struggling. Telling UI to SHOW modal...");
            this.emitMessage({ outputData: { message: "impedance_warning", code: 270 } });
          }
        } else {
          if (this.sameImpedanceCounter >= 20) {
            this.logger.info("User grabbed handles. Telling UI to HIDE modal...");
            this.emitMessage({ outputData: { message: "impedance_resolved", code: 272 } });
          }
          this.lastImpedanceCode = data;
          this.sameImpedanceCounter = 0;
        }
        return;
      case STATES.MEASURING_50KHZ:
      case STATES.MEASURING_6_25KHZ:
      case STATES.DETECTING_STEP_OFF:
        if (isUnsetState && commandEcho[0] !== STATES.INIT && commandEcho[0] !== STATES.PREPARE_SETUP) {
          this._clear();
          this.currentState = await this.tanita.transition("undefined", COMMANDS.RESET);
          await this._sleep(2);
        }
        return;
      default:
        if (this.currentState === STATES.OUTPUTTING_DATA) {
          try {
            const result = JSON.parse(this._stringToJSON(data.replace("{", "").replace('"', "")));
            this.tempFile.outputData = {
              message: "measure_finish",
              bmi: parseFloat(result.MI),
              weight: parseFloat(result.Wk),
              clothingWeight: parseFloat(result.Pt),
              fatMass: parseFloat(result.FW),
              boneMass: parseFloat(result.bW),
              muscleMass: parseFloat(result.mW),
              muscleScore: parseFloat(result.sW),
              bodyWater: parseFloat(result.ww),
              visceralFat: parseFloat(result.IF),
              restingMetabolicRate: parseFloat(result.rB),
              metabolicAge: parseFloat(this._bCScoreAlgorithm(this.tempFile.inputData.age, result.rA)),
              leanMass: this._algoritmoMassaMagra(result.bW, result.mW, result.Wk),
            };
            this.logger.info(this.tempFile.outputData);
            this.emitMessage(this.tempFile);
            this.currentState = await this.tanita.transition(this.currentState, COMMANDS.CHECK_STEP_OFF);
          } catch (e) {
            this.logger.error(`Failed to parse final payload: ${e.message}`);
            this._emitError(new Error(this.errorMap.get(E_Measurement), { cause: E_Measurement }));
            await this.standbyMachine();
          }
        }
        return;
    }
  }

  // -- Public API -------------------------------------------------------------

  async measureStart(data) {
    // AUTO-RECONNECT CHECK: If the port isn't open, try to open it now
    if (!this.port || !this.port.isOpen) {
      this.logger.info("Port not open. Attempting to connect to scale...");
      try {
        await this.open();
      } catch (err) {
        this.logger.error("Still cannot connect to scale. Is it powered on?");
        this._emitError(new Error(this.errorMap.get(E_PlatformNotDetected), { cause: E_PlatformNotDetected }));
        return;
      }
    }

    this.tempFile.inputData = {
      bodyType: data.bodyType,
      shoes: data.shoes,
      age: data.age,
      height: data.height,
      genre: data.genre,
      clothing: data.clothing
    };

    this._startSessionWatchdog();

    if (!this.measureStarted) {
      this.measureStarted = true;
      if (this.currentState === STATES.PREPARE_SETUP) {
        this.logger.info('Scale already in S1. Running setup directly...');
        await this._sendParameters(this.tempFile.inputData);
      } else {
        if (!this.currentState || this.currentState === "undefined") {
          this.currentState = STATES.INIT;
          this.tanita.value = STATES.INIT;
        }
        this.currentState = await this.tanita.transition(STATES.INIT, COMMANDS.NOPC_TO_PC);
      }
    } else {
      this.logger.error("already_started");
      this.emitMessage({ outputData: { message: "already_started" } });
    }
  }

  async measureBW() {
    this._startSessionWatchdog();
    if (this.currentState === STATES.SETUP_COMPLETED) {
      this.currentState = await this.tanita.transition(this.currentState, COMMANDS.MEASURE_WEIGHT);
    } else if (this.currentState === STATES.DETECT_CONTACT) {
      this.logger.warn(`current state is SD instead of S2; advancing to 50kHz impedance`);
      this.currentState = await this.tanita.transition(this.currentState, COMMANDS.MEASURE_IMPEDANCE_50KHZ);
    } else {
      this.logger.error(`current state is not S2 or SD, current state: ${this.currentState}`);
      throw new Error(this.errorMap.get(E_GenericOnPlugin), { cause: E_GenericOnPlugin });
    }
  }

  async measureBI() {
    this._startSessionWatchdog();
    if (this.currentState === STATES.DETECT_CONTACT) {
      this.currentState = await this.tanita.transition(this.currentState, COMMANDS.MEASURE_IMPEDANCE_50KHZ);
    } else {
      this.logger.error(`current state is not SD, current state : ${this.currentState}`);
      throw new Error(this.errorMap.get(E_GenericOnPlugin), { cause: E_GenericOnPlugin });
    }
  }

  async measureStop() {
    this.logger.info("UI requested measureStop. Aborting hardware session...");
    await this.resetMachine();
  }

  async checkStatus() {
    try {
      this.logger.info("Checking scale status...");
      const msg = await this._sendAndReceive(COMMANDS.CHECK_STATUS, "");
      await this._checkResponse(msg);
    } catch (e) {
      this.logger.error(`Scale is powered off or disconnected: ${e.message}`);
      // Pass TRUE to try waking the scale up via the relay
      this._emitError(new Error(this.errorMap.get(E_PlatformNotDetected), { cause: E_PlatformNotDetected }), true);
      this.currentState = STATES.INIT;
      this.tanita.value = STATES.INIT;
      this._clear();
    }
  }

  async standbyMachine() {
    if (this.isResetting) return;
    this.isResetting = true;

    this.logger.info("Sending Standby (q) command to clear current measurement...");
    try {
      // The scale replies to 'q' with an '@', so we can safely use _sendAndReceive
      const msg = await this._sendAndReceive(COMMANDS.STANDBY, '');
      await this._checkResponse(msg);
      this._clear();
    } catch (e) {
      this.logger.error(`Failed to send standby: ${e.message}`);
      this._clear();
    } finally {
      this.isResetting = false;
    }
  }

  async resetMachine() {
    if (this.isResetting) {
      this.logger.info("Machine is already aborting a session. Skipping duplicate UI reset.");
      return;
    }

    if (this.currentState === STATES.INIT || this.currentState === STATES.PREPARE_SETUP) {
      this.logger.info(`Machine is already in ${this.currentState}. Skipping redundant standby.`);
      this._clear();
      return;
    }

    this.isResetting = true;
    this.logger.info("UI requested session reset. Sending graceful Standby (q) command...");

    try {
      // Send 'q', wait for '@'. 
      // _checkResponse catches '@', automatically asks 'S?', and sets currentState to S1
      const msg = await this._sendAndReceive(COMMANDS.STANDBY, '');
      await this._checkResponse(msg);
      // Just clean up the remaining variables
      this._clear();
    } catch (e) {
      this.logger.error(`Failed to gracefully abort session: ${e.message}`);
      this._clear(true);
      // Fallback: If 'q' fails, then try the hard 'Q' reset
    } finally {
      this.isResetting = false;
    }
  }
}

// -----------------------------------------------------------------------------
// Module exports
// -----------------------------------------------------------------------------

module.exports = {
  TanitaDC13C
};
