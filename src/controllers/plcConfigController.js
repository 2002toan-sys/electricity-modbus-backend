import { plcConfigurationUseCases } from '../container.js';
import { parseInteger, parsePlcPayload } from '../utils/configPayload.js';

export const getPlcsConfig = (req, res) => {
  try {
    return res.status(200).json(plcConfigurationUseCases.list());
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

export const createPlc = async (req, res) => {
  try {
    const floor = parseInteger(req.body?.floor);
    if (!Number.isInteger(floor) || floor < 1 || floor > 99) {
      return res.status(400).json({ error: 'PLC floor must be an integer between 1 and 99' });
    }
    const parsed = parsePlcPayload(req.body || {});
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const result = await plcConfigurationUseCases.create(floor, parsed.plc);
    return res.status(201).json({ success: true, ...result });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: 'A PLC is already configured for this floor' });
    }
    return res.status(error.status || 500).json({ error: error.message });
  }
};

export const updatePlc = async (req, res) => {
  try {
    const floor = parseInteger(req.params.floor ?? req.body?.floor);
    if (!Number.isInteger(floor) || floor < 1 || floor > 99) {
      return res.status(400).json({ error: 'Invalid PLC floor' });
    }
    const parsed = parsePlcPayload(req.body || {});
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const result = await plcConfigurationUseCases.update(floor, parsed.plc);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.message });
  }
};

export const deletePlc = async (req, res) => {
  try {
    const floor = parseInteger(req.params.floor);
    if (!Number.isInteger(floor) || floor < 1 || floor > 99) {
      return res.status(400).json({ error: 'Invalid PLC floor' });
    }
    const result = await plcConfigurationUseCases.delete(floor);
    return res.status(200).json(result);
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.message });
  }
};
