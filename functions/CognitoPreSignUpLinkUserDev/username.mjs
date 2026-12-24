export const splitUsername = (username) => {
  // Split at the FIRST underscore only: Microsoft and Apple ids can contain "_" or ".".
  const cut = username.indexOf("_");
  return cut > 0
    ? { providerName: username.slice(0, cut), providerUserId: username.slice(cut + 1) }
    : { providerName: username, providerUserId: "" };
};
