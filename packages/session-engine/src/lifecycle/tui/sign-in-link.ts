// Re-exported from @aico/shared/tool-login so session-engine, Tether, and
// web-server share one wrapped-URL and device-code extractor.
export {
  extractDeviceCode,
  extractSignInLink,
  SIGN_IN_TITLE,
  signInToolOf,
} from '@aico/shared/tool-login'
