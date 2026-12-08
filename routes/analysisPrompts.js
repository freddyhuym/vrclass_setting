const express = require('express');
const router = express.Router();
const AnalysisPrompt = require('../models/AnalysisPrompt');

// 取得全部（最近修改的在前），可用 q 依名稱 / 說明搜尋
router.get('/', async (req, res, next) => {
  try {
    const { q } = req.query;
    const re = q ? new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
    const filter = re ? { $or: [{ name: re }, { description: re }] } : {};
    const list = await AnalysisPrompt.find(filter).sort({ updatedAt: -1 }).lean();
    res.json({ success: true, data: list });
  } catch (e) {
    next(e);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const doc = await AnalysisPrompt.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ success: false, message: '找不到分析 prompt' });
    res.json({ success: true, data: doc });
  } catch (e) {
    next(e);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    const content = String(req.body.content || '').trim();
    const description = String(req.body.description || '').trim() || undefined;
    if (!name || !content) {
      return res.status(400).json({ success: false, message: '需要名稱與 prompt 內容' });
    }
    const doc = await AnalysisPrompt.create({ name, description, content });
    res.status(201).json({ success: true, data: doc });
  } catch (e) {
    next(e);
  }
});

router.put('/:id', async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    const content = String(req.body.content || '').trim();
    const description = String(req.body.description || '').trim();
    if (!name || !content) {
      return res.status(400).json({ success: false, message: '需要名稱與 prompt 內容' });
    }
    const doc = await AnalysisPrompt.findByIdAndUpdate(
      req.params.id,
      { $set: { name, description, content } },
      { new: true }
    );
    if (!doc) return res.status(404).json({ success: false, message: '找不到分析 prompt' });
    res.json({ success: true, data: doc });
  } catch (e) {
    next(e);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const doc = await AnalysisPrompt.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: '找不到分析 prompt' });
    res.json({ success: true });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
