// Built-in plugin longbridge: discovered by ./plugin-registry.mjs exactly like a
// third-party native plugin, so the built-ins prove the plugin contract.
// The adapter itself stays in ../../connector-registry.mjs — one copy, no fork.
import { CONNECTORS } from '../../connector-registry.mjs'

export default CONNECTORS.longbridge
