// DP-260: deploy-core-worker keeps membership facts and policy decisions per isolate. A test file is one isolate whose
// fakes change from test to test (and within a test: a reader, then a writer, with the same facts), so the suites
// run with both turned off and forgotten before each test; auth-cache.test.ts turns them on and tests them.
import { clearMembershipFactsCache } from "@deploy-core-worker/membership-client";
import { clearPolicyDecisionCache } from "@deploy-core-worker/policy-client";

beforeEach(() => {
  clearMembershipFactsCache(false);
  clearPolicyDecisionCache(false);
});
