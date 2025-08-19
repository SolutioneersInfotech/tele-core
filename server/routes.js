const express = require('express');
const twilioCallingAgents = require('./controller/twilioCallingAgent');
const twilio = require('twilio');
const extractIntentEntities = require('./nlu');
const getDynamicResponse = require('./dialogueManager');
const upload = require('./utils/multer');
const elevenLabsTTS = require('./controller/voice-train/elevenLabsTTS');
const path = require('path');
const fs = require('fs');
const twilioCallRecordings = require('./controller/twiliocallrecordings');
const playRecording = require('./controller/playRecordings');
const userResponse = require('./controller/userResponse');


const router = express.Router();

router.post('/twilio-calling-agent', twilioCallingAgents );
 
router.post('/handle-user-response',userResponse);

router.get('/twilio-call-recordings', twilioCallRecordings);

router.get('/play-recordings/:sid', playRecording);






module.exports=router; 