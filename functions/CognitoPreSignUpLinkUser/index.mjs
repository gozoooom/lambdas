import { CognitoIdentityProviderClient, ListUsersCommand, AdminLinkProviderForUserCommand, AdminUpdateUserAttributesCommand} from "@aws-sdk/client-cognito-identity-provider";

const cognitoClient = new CognitoIdentityProviderClient({region: "us-west-2"});

const providerNamesLowerCaseLookup = {
  "google": "Google",
  "facebook": "Facebook",
}

export const handler = async (event) => {

  console.log('Event Properties: ', event)
  
  const userPoolId = event.userPoolId
  const email = event.request.userAttributes.email
  const username = event.userName
  const [providerName, providerUserId] = username.split('_')
  

  switch(event.triggerSource) {
    case 'PreSignUp_ExternalProvider': 
      const providerNameCorrect = providerNamesLowerCaseLookup[providerName.toLowerCase()]
      if (!providerNameCorrect) {
        throw new Error(`Unsupported provider: ${providerName}`)
      }


      const listUsersCommand = new ListUsersCommand({
        UserPoolId: userPoolId,
        Filter: `email = "${email}"`,
      });
  
      const listUsersResponse = await cognitoClient.send(listUsersCommand);
      console.log('List Users Response: ', listUsersResponse)

      if (listUsersResponse.Users?.length) {
        const user = listUsersResponse.Users[0];
        const linkProviderCommand = new AdminLinkProviderForUserCommand({
          UserPoolId: userPoolId,
          DestinationUser: {
            ProviderAttributeValue: user.Username,
            ProviderName: 'Cognito',
          },
          SourceUser: {
            ProviderAttributeName: 'Cognito_Subject',
            ProviderAttributeValue: providerUserId,
            ProviderName: providerNameCorrect,
          },
        });
        await cognitoClient.send(linkProviderCommand);
      }
      
      
      event.response.autoConfirmUser = true;
      event.response.autoVerifyEmail = true;
      break
  }

  return event;
};
