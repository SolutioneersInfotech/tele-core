const express = require('express');
const twilioCallingAgents = require('./controller/twilioCallingAgent');
const twilio = require('twilio');
const VoiceResponse = twilio.twiml.VoiceResponse;



const router = express.Router();

router.post('/twilio-calling-agent', twilioCallingAgents );


module.exports=router;