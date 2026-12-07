import { openOaState as openState, withOaClientUsingState, type OaClient as ProviderClient,
  type OaBudget, type OaClientOptions, type OaInvocationContext, type OaProfile } from '../../providers/oa/session.js';
import { OaResourceState } from '../../providers/oa/resource-state.js';

export { OaBudget, pinOaContext, loadOaProfile, hasOaState, oaWriteScope, type OaProfile } from '../../providers/oa/session.js';

export type OaClient = ProviderClient<OaResourceState>;

/** Use the provider's existing database connection and budget with the legacy claim methods. */
export function openOaState(profile: OaProfile, budget: OaBudget, readOnly: boolean): OaResourceState {
  return openState(profile, budget, readOnly, OaResourceState);
}

export function withOaClient<T>(context: OaInvocationContext, run: (client: OaClient) => Promise<T>,
  options: OaClientOptions = {}): Promise<T> {
  return withOaClientUsingState(context, OaResourceState, run, options);
}
