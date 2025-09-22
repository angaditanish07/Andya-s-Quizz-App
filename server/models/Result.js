const mongoose = require('mongoose');

const resultSchema = new mongoose.Schema({
  quizCode: { type: String, required: true, index: true },
  title: { type: String },
  finalLeaderboard: [
    {
      position: Number,
      name: String,
      score: Number
    }
  ],
  totalQuestions: Number,
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Result', resultSchema);


