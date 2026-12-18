"""Run once from the Python environment used for training."""
from pathlib import Path
import shutil
from ultralytics import YOLO

root = Path(__file__).resolve().parent
weights = root / "best.pt"
if not weights.is_file():
    raise SystemExit("Copy your trained best.pt next to export_model.py.")
model = YOLO(str(weights))
if model.task != "detect" or len(model.names) != 1:
    raise SystemExit("Expected a single-class YOLO detection model.")
print("Class 0:", model.names[0])
# Извези фиксен влез и сурови детекции. NMS се извршува во прелистувачот.
if getattr(model.model, "end2end", False):
    model.model.end2end = False
path = model.export(format="onnx", imgsz=512, opset=17, dynamic=False,
                    simplify=False, nms=False, half=False, device="cpu")
import onnx
graph = onnx.load(path).graph
shape = [d.dim_value for d in graph.output[0].type.tensor_type.shape.dim]
if len(shape)!=3 or shape[:2]!=[1,5]:
    raise SystemExit(f"Expected [1,5,N], received {shape}. Check the YOLO export.")
target = root / "docs" / "best.onnx"
shutil.copyfile(path, target)
print("Ready:", target)
