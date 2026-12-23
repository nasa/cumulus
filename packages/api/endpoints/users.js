'use strict';

const EarthdataLoginClient = require('@cumulus/oauth-client');
const { verifyJwtToken } = require('../lib/token');

/**
  * retrieves user info object from Earthdata Login
  *
  * @param {Object} token - bearer token issued by Earthdata Login
  * @returns {Promise<Object>} The user object (see example)
  *
  * @example
  *
  * {
  *  "uid": "janedoe",
  *  "first_name": "Jane",
  *  "last_name": "Doe",
  *  "registered_date": "15 Sep 2015 12:42:17PM",
  *  "email_address": "janedoe@example.com",
  *  "country": "United States",
  *  "affiliation": "Government",
  *  "authorized_date": "21 Apr 2016 01:13:28AM",
  *  "allow_auth_app_emails": true,
  *  "agreed_to_meris_eula": false,
  *  "agreed_to_sentinel_eula": false,
  *  "app_content": {
  *     "param1": "value1",
  *     "app_groups": {
  *         "test": {
  *            "param2": "value2"
  *          }
  *      }
  *  },
  *  "user_groups": [],
  *  "user_authorized_apps": 3
  * }
*/
async function userInfo(req) {
  // Parse the Authorization header
  const [jwtToken] = req.headers.authorization.trim().split(/\s+/);
  const { username: userName, accessToken } = verifyJwtToken(jwtToken);
  const params = { token: accessToken, xRequestId: '', username: userName };
  return await EarthdataLoginClient.getUserInfo(params);
}

/**
  * sets user app content in Earthdata Login
  *
  * @param {string} token - bearer token issued by Earthdata Login
  * @param {string} appContent - app content to be set in Earthdata Login
  * @returns {undefined} - none
  *
*/
async function userAppContent(req, appContent) {
  const [jwtToken] = req.headers.authorization.trim().split(/\s+/);
  const { username: userName, accessToken } = verifyJwtToken(jwtToken);

  const params = { token: accessToken,
    username: userName,
    appContent: appContent };
  return await EarthdataLoginClient.setUserAppContent(params);
}

module.exports = {
  userInfo,
  userAppContent,
};
