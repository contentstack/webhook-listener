[![Contentstack](https://www.contentstack.com/docs/static/images/contentstack.png)](https://www.contentstack.com/)

Contentstack is a headless CMS with an API-first approach. It is a CMS that developers can use to build powerful cross-platform applications in their favorite languages. Build your application frontend, and Contentstack will take care of the rest. [Read More](https://www.contentstack.com/). 


## Contentstack Webhook Listener

Contentstack DataSync lets you sync your Contentstack data with your database, enabling you to save data locally and serve content directly from your database. It is a combination of four powerful modules that is [DataSync Webhook Listener](https://github.com/contentstack/webhook-listener), [DataSync Manager](https://github.com/contentstack/datasync-manager), [DataSync Asset Store Filesystem](https://github.com/contentstack/datasync-asset-store-filesystem), DataSync Content Store — [Filesystem](https://github.com/contentstack/datasync-content-store-filesystem) and [MongoDB](https://github.com/contentstack/datasync-content-store-mongodb).

The Contentstack Webhook Listener is an HTTP web server used to notify the module when a webhook is triggered. As soon as the webhook is triggered, the data synchronization process begins by notifying the specific module, that is, DataSync Manager.

## Prerequisite

Node.js 20+


## Usage

```js
import * as listener from '@contentstack/wehbook-listener';

// Function which will get called when webhook triggered
let notify: function (data) {
     
}

register(notify)

// Start listener 
start({
	listener:{
		endpoint: '/register',
		basic_auth:{
			user:"admin",
			pass: "admin"
		}
	}	
})

```

**NOTE**: Configure Contentstack webhook with public url of this webhook listener server. 
Read more about Contentstack webhooks [here](https://www.contentstack.com/docs/guide/webhooks).


## Configuration

| Property       | DataType     | Default |Description |
| :------------- | :---------- | :---------- | :---------- |
|  listener.port | number      | 5000| **Optional.** A port for starting the webhook listener. |
|  listener.endpoint | string      |  /notify| **Optional.** The URL where the webhook should be triggered. |
|  listener.basic_auth.user | string      | -| **Optional.** Basic auth username. |
|  listener.basic_auth.pass | string      |  -| **Optional.** Basic auth password. |
|  listener.host | string      | all interfaces | **Optional.** Address to bind to, for example `127.0.0.1`. When not set the server listens on all interfaces, as before. |
|  listener.respondWithErrorStatus | boolean | false | **Optional.** Off: the answer is sent at once and is 200 even if the sync engine fails, as before (the failure is only logged). On: the listener waits up to `notifyWaitMs` for the engine and answers 500 when it fails. See the warning below. |
|  listener.notifyWaitMs | number      | 2000 | **Optional.** Only used when `respondWithErrorStatus` is on. How long to wait for the engine. A sync that is still running after this time is answered 200. `0` is not "off": a failure that is already known is still answered 500. |
|  listener.signature.secret | string      | - | **Optional.** Turns on the shared secret HMAC check. Off by default. If `listener.signature` is set with an empty secret, the listener refuses to start. |
|  listener.signature.header | string      | x-webhook-signature | Header that carries the signature. |
|  listener.signature.algorithm | string      | sha256 | Any algorithm supported by Node `crypto.createHmac`. |
|  listener.signature.encoding | string      | hex | `hex` or `base64`. |
|  listener.signature.timestampHeader | string      | - | **Optional.** Header with a timestamp. When set the signed text is `<timestamp>.<raw body>` and a timestamp older than `toleranceSeconds` (default 300) is rejected. This limits replay. |

### Warning: error statuses and webhook health

Contentstack treats any answer that is not 2xx as a failure, retries, and disables the webhook after repeated
5xx answers (reported as 10 in a row, from the Contentstack product wiki, not checked against the webhook
service). A disabled webhook must be turned on again by hand, and nothing reaches the listener until then.
That is why `respondWithErrorStatus` is off by default. A locked engine is never answered 503: the engine
runs again after it unlocks. If you turn the option on, watch the webhook state in Contentstack.

Note: a failed notify on the default path is now logged with its masked stack (the text of the error
is masked as a string).

An empty configured secret never authenticates. Header and basic auth values must be strings or numbers (not NaN), and `signature.secret` must be a string. A
`signature` block with an empty secret fails closed (401), and `setConfig` refuses such a config.
Masking by value applies to secrets of 6 characters or more; shorter values are masked by key name only, and
the basic auth user name is never masked by value. `basic_auth` with an empty user or password, a `headers`
entry with an empty value, or an empty `signature.secret` makes `start` fail with a message.

### Transport security

The listener speaks plain HTTP only. It does not do TLS. Terminate TLS in front of it (a load balancer,
an ingress or a reverse proxy) and set `listener.host` to `127.0.0.1` or a private address when the proxy
runs on the same host.

### Webhook signature check (optional)

This is a generic shared secret HMAC over the raw request body, with a configurable header name and
algorithm. It is not verified against the Contentstack webhook signature scheme. Use it when a proxy in
front of the listener adds a signature, or after you have checked how your webhook sender signs requests.
Basic auth and custom headers are compared in constant time. Secrets are masked in debug and error output, by key name and by value (every configured secret value, header values, and uri credentials). The signature may be given in upper or lower case hex.


### Further Reading

- [Getting started with Contentstack DataSync](https://www.contentstack.com/docs/guide/synchronization/contentstack-datasync)
- [Contentstack DataSync](https://www.contentstack.com/docs/guide/synchronization/contentstack-datasync/configuration-files-for-contentstack-datasync) doc lists the configuration for different modules


### Support and Feature requests
If you have any issues working with the library, please file an issue here at Github.

You can send us an e-mail if you have any support or feature requests. Our support team is available 24/7 on the intercom. You can always get in touch and give us an opportunity to serve you better!


### License
This repository is published under the [MIT license](LICENSE).
