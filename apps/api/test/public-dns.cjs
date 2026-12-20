// Deterministic public and private DNS answers for the child API's webhook tests.
const dns = require("node:dns/promises");
const lookup = dns.lookup;
dns.lookup = (hostname, options) => {
  if (hostname === "payments.example.com" || hostname === "hooks.example.com")
    return Promise.resolve([{ address: "8.8.8.8", family: 4 }]);
  if (hostname === "private.example.com")
    return Promise.resolve([{ address: "10.0.0.1", family: 4 }]);
  return lookup(hostname, options);
};
