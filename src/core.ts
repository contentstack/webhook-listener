/*!
 * contentstack-webhook-listener
 * copyright (c) Contentstack LLC
 * MIT Licensed
 */

'use strict';

import BasicAuth from 'basic-auth';
import * as bodyParser from 'body-parser';
import { debug as Debug } from 'debug';
import { createServer } from 'http';
import { logger as log } from './logger';
import { MESSAGES } from './messages';
import { checkSignature, collectSecrets, mask, maskText, safeEqual } from './security';


let _config: any = {};
let _notify: any;
// secrets are collected when needed, so a value changed by setConfig is covered
const safeText = (e: any) => {
  let text: string;
  if (e && typeof e === 'object') {
    if (typeof e.stack === 'string') {
      text = e.stack;
    } else if (typeof e.message === 'string') {
      text = e.message;
    } else {
      try { text = JSON.stringify(e); } catch (x) { text = String(e); }
    }
  } else {
    text = String(e);
  }
  return maskText(text, collectSecrets(_config));
};
const debug = Debug('webhook:listener');

let jsonParser = bodyParser.json({ limit: '1mb' });
/**
 * Handle requests with enhanced error handling for socket issues
 * @param {Object} request request object
 * @param {Object} response response object
 */
const requestHandler = (request, response) => {
  // Set up error handling for the request/response cycle
  const handleSocketError = (error) => {
    debug('Socket error in request handler:', error);
    if (!response.headersSent) {
      try {
        response.statusCode = 500;
        response.statusMessage = 'Internal Server Error';
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ error: { message: 'Connection error occurred' } }));
      } catch (writeError) {
        debug('Failed to send error response:', writeError);
      }
    }
  };
  
  // Handle socket hang up and connection reset errors
  request.on('error', handleSocketError);
  response.on('error', handleSocketError);
  
  // Handle client disconnect
  request.on('close', () => {
    debug('Client disconnected during request processing');
  });
  
  log.info(MESSAGES.REQUEST_RECEIVED);
  if (debug.enabled) {
    debug('_config', mask(_config, collectSecrets(_config)));
  }
  // Explicitly remove or override the X-Powered-By header
  response.setHeader('X-Powered-By', ''); 
  return Promise.resolve().then(() => {
    // Should be a POST call.
    if (request.method && request.method !== 'POST') {
      debug(MESSAGES.ONLY_POST_SUPPORTED);
      return Promise.reject({
        body: `Only POST requests are supported.`,
        statusCode: 400,
        statusMessage: 'Not allowed',
      });
    }
  }).then(() => {
    // validate endpoint
    debug(MESSAGES.REQUEST_INVOKED(request.url));
    if (_config && _config.listener && request.url !== _config.listener.endpoint) {
      debug(MESSAGES.URL_AUTH_FAILED);
      return Promise.reject({
        body: `${request.url} not found.`,
        statusCode: 404,
        statusMessage: 'Not Found',
      });
    }
  }).then(() => {
    // verify authorization
      if (_config && _config.listener && _config.listener.basic_auth) {
        debug(MESSAGES.VALIDATING_BASIC_AUTH);
        const creds = BasicAuth(request);
        const userOk = !!creds && safeEqual(creds.name, _config.listener.basic_auth.user);
        const passOk = !!creds && safeEqual(creds.pass, _config.listener.basic_auth.pass);
        if (!userOk || !passOk) {
        debug(MESSAGES.BASIC_AUTH_FAILED);
        return Promise.reject({
          body: 'Invalid Basic auth.',
          statusCode: 401,
          statusMessage: 'Unauthorized',
        });
      }
    }
  }).then(() => {
    // validate custom headers
    debug(MESSAGES.VALIDATING_CUSTOM_HEADERS);
    if (_config && _config.listener) {
      for (const headerKey in _config.listener.headers) {
        debug(MESSAGES.VALIDATING_HEADERS);
        if (!safeEqual(request.headers[headerKey], _config.listener.headers[headerKey])) {
          debug(MESSAGES.HEADER_NOT_FOUND(headerKey));
          return Promise.reject({
              body: 'Header key mismatch.',
              statusCode: 417,
              statusMessage: 'Expectation failed',
            });
        }
      } 
    }
  }).then(async () => {
    debug(MESSAGES.PARSING_JSON);
    try {
      const sigCfg = _config.listener && _config.listener.signature;
      // a signature block with an empty secret fails closed instead of turning the check off
      const sigOn = !!sigCfg;
      if (_config.reqBodyLimit || sigOn) {
        jsonParser = bodyParser.json({
          limit: _config.reqBodyLimit || '1mb',
          verify: (req: any, _res: any, buf: Buffer) => { if (sigOn) { req.rawBody = buf; } },
        });
      }
      await new Promise((resolve, reject) => {
        jsonParser(request, response, (err) => {
          if (err) {
            reject(err);
          } else {
            resolve(undefined);
          }
        });
      });
      if (sigOn) {
        const sigError = checkSignature(sigCfg, request.headers, request.rawBody);
        if (sigError) {
          debug('Signature check failed: %s', sigError);
          return Promise.reject({
            body: 'Invalid signature.',
            statusCode: 401,
            statusMessage: 'Unauthorized',
          });
        }
      }
      const body = request.body;
      const type = body.module;
      const event = body.event;
      let locale;

      if (type !== 'content_type') {
        locale = body.data.locale;
      }
      debug('_config.listener.actions[type]', _config.listener.actions[type]);
      debug(MESSAGES.EVENT, event);
      // validate event:type
      if (
        !_config.listener.actions[type] ||
        _config.listener.actions[type].indexOf(event) === -1
      ) {
        debug(MESSAGES.EVENT_NOT_DEFINED(event, type));
        return Promise.reject({
          body: `${event}:${type} not defined for processing`,
          statusCode: 403,
          statusMessage: 'Forbidden',
        });
      }

      const data: any = {};
      switch (type) {
        case 'asset':
          data.data = body.data.asset;
          data.locale = locale;
          data.content_type_uid = '_assets';
          break;
        case 'entry':
          data.locale = locale;
          data.data = body.data.entry;
          data.content_type = body.data.content_type;
          data.content_type_uid = body.data.content_type.uid;
          break;
        default:
          data.content_type = body.data;
          data.content_type_uid = '_content_types';
          break;
      }
      data.event = event;
      if (_config.listener.respondWithErrorStatus !== true) {
        // Default, as before: do not wait, answer 200, log a failure.
        _notify(data).then((result) => {
          debug(MESSAGES.DATA_RECEIVED_NOTIFY, result);
        }).catch((error) => {
          log.error(MESSAGES.ERROR_OCCURRED_NOTIFY, safeText(error));
          debug('Notify function error details:', safeText(error));
        });
      } else {
        // Option on: wait a short time for the engine and answer a failure with 500.
        // A long running sync is not waited for. A locked engine (null) is never a 503:
        // the engine runs again after an unlock, and repeated 5xx disable the webhook.
        const waitMs = typeof _config.listener.notifyWaitMs === 'number' ? _config.listener.notifyWaitMs : 2000;
        try {
          const pending = Promise.resolve(_notify(data));
          const first: any = await Promise.race([
            pending.then((v) => ({ value: v })),
            new Promise((resolve) => setTimeout(() => resolve({ pending: true }), waitMs).unref()),
          ]);
          if (first.pending) {
            pending.catch((error) => log.error(MESSAGES.ERROR_OCCURRED_NOTIFY, safeText(error)));
          } else if (first.value === null) {
            log.warn('Engine is locked, the notification was not processed now.');
          }
        } catch (error) {
          log.error(MESSAGES.ERROR_OCCURRED_NOTIFY, safeText(error));
          return Promise.reject({
            body: 'Notification failed.',
            statusCode: 500,
            statusMessage: 'Internal Error',
          });
        }
      }
      return Promise.resolve({ statusCode: 200, statusMessage: 'OK', body: data });
    } catch (err) {
      // Log the full error internally for debugging
      log.error('Error processing request:', safeText(err));
      
      // Return only safe, generic error message to client
      return Promise.reject({
        body: 'Failed to process request',
        statusCode: 500,
        statusMessage: 'Internal Error',
      });
    }
  }).then((value) => {
    debug(MESSAGES.VALUE, value);
    
    // Check if response is still writable before sending
    if (!response.headersSent && !response.destroyed) {
      try {
        response.setHeader('Content-Type', 'application/json');
        response.statusCode = value.statusCode;
        response.statusMessage = value.statusMessage;
        // Example: Return only safe fields
        const safeBody = {
          data: value.body?.data || value?.body || null
        };

        response.end(JSON.stringify(safeBody));
      } catch (writeError) {
        debug('Failed to send success response:', writeError);
      }
    }
    return;
  }).catch((error) => {
    debug(MESSAGES.ERROR, error);
    
    // Enhanced error response handling
    if (!response.headersSent && !response.destroyed) {
      try {
        const safeError = {
          statusCode: error.statusCode || 500,
          statusMessage: error.statusMessage || 'Internal Server Error',
          body: typeof error.body === 'string' 
          ? error.body 
          : (typeof error.body === 'object' && error.body !== null
              ? JSON.stringify(error.body)
              : 'An unexpected error occurred.'),    
        };
        
        response.setHeader('Content-Type', 'application/json');
        response.statusCode = safeError.statusCode;
        response.statusMessage = safeError.statusMessage;
        response.end();
      } catch (writeError) {
        debug('Failed to send error response:', writeError);
        // Last resort - try to close the connection
        try {
          response.destroy();
        } catch (destroyError) {
          debug('Failed to destroy response:', destroyError);
        }
      }
    }
    return;
  });
};

/**
 * Creates server for webhook listener.
 * @param {Object} config
 * @param {Function} notify
 * @returns {http.Server}
 */
export function createListener(config, notify) {
  if (!config) { throw new Error('Please provide configurations.'); }
  if (!notify) { throw new Error('Please provide notify function.'); }

  _config = config;
  _notify = notify;

  return createServer(requestHandler);
}
