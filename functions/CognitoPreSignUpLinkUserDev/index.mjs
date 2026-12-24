// DEV-ONLY copy of CognitoPreSignUpLinkUser (PreSignUp trigger).
// Used by: customer dev pool us-west-2_YbCcOFoOH and mechanic dev pool us-west-2_txbLud6fS.
// Prod (us-west-2_aWEnHDaAh) still uses CognitoPreSignUpLinkUser. When this is proven on dev,
// copy this file over functions/CognitoPreSignUpLinkUser/index.mjs, publish a version for rollback, then deploy.
//
// What it does: when someone signs in with Google/Facebook/Microsoft/Apple and an account with the
// same VERIFIED email already exists, link the social login to that account instead of making a second one.
import { CognitoIdentityProviderClient, ListUsersCommand, AdminLinkProviderForUserCommand } from "@aws-sdk/client-cognito-identity-provider";

import { splitUsername } from "./username.mjs";

const cognitoClient = new CognitoIdentityProviderClient({ region: "us-west-2" });

// Cognito usernames for social sign-ins look like "<provider>_<id>". Values are the
// provider names exactly as configured on the user pools.
const providerNamesLowerCaseLookup = {
  google: "Google",
  facebook: "Facebook",
  microsoft: "Microsoft",            // OIDC provider named "Microsoft" (consumers tenant)
  signinwithapple: "SignInWithApple",
};

const attr = (user, name) => user.Attributes?.find((a) => a.Name === name)?.Value;

export const handler = async (event) => {
  if (event.triggerSource !== "PreSignUp_ExternalProvider") return event;

  const userPoolId = event.userPoolId;
  const email = (event.request.userAttributes.email || "").trim().toLowerCase();
  const { providerName, providerUserId } = splitUsername(event.userName);
  const provider = providerNamesLowerCaseLookup[providerName.toLowerCase()];
  if (!provider) throw new Error(`Unsupported provider: ${providerName}`);

  // Log the provider only: never the email or the full event (PII).
  console.log("PreSignUp_ExternalProvider", { userPoolId, provider, hasEmail: Boolean(email) });

  if (email && providerUserId && !/["\\]/.test(email)) {
    const { Users = [] } = await cognitoClient.send(new ListUsersCommand({
      UserPoolId: userPoolId,
      Filter: `email = "${email}"`,
      Limit: 10,
    }));
    // Link only to a native (email/password) account whose email was VERIFIED. Linking to an
    // unverified account would let someone pre-register a victim's email and take over their social login.
    const target = Users.find((u) => u.UserStatus !== "EXTERNAL_PROVIDER" && attr(u, "email_verified") === "true");
    if (target) {
      await cognitoClient.send(new AdminLinkProviderForUserCommand({
        UserPoolId: userPoolId,
        DestinationUser: { ProviderName: "Cognito", ProviderAttributeValue: target.Username },
        SourceUser: { ProviderName: provider, ProviderAttributeName: "Cognito_Subject", ProviderAttributeValue: providerUserId },
      }));
      console.log("linked", { provider });
    } else {
      console.log("no verified native account to link", { provider, candidates: Users.length });
    }
  }

  event.response.autoConfirmUser = true;
  event.response.autoVerifyEmail = Boolean(email);
  return event;
};
