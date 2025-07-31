const express = require('express');
const twilioCallingAgents = require('./controller/twilioCallingAgent');

const router = express.Router();

router.post('/twilio-calling-agent', twilioCallingAgents );


module.exports=router;