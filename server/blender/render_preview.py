import argparse
import json
import os
import sys
import urllib.request
import bpy

PLATE_PREFIX = "Plate_"
RED_BLOCK_NAMES = {"RedWoolBlock", "ClayRed", "BridgeBlock_Red"}
CAMERA_1_NAME = "Camera_Plates"
CAMERA_2_NAME = "Camera_Blocks"

REQUIRED_ITEMS = [
    "bow_standby.png", "diamond.png", "diamond_sword.png", "diamond_pickaxe.png",
    "diamond_axe.png", "emerald.png", "ender_pearl.png", "gold_sword.png",
    "gold_pickaxe.png", "gold_axe.png", "iron_ingot.png", "wood_pickaxe.png",
    "wood_sword.png", "wood_axe.png", "apple_golden.png", "fireball.png",
]


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--out1", required=True)
    parser.add_argument("--out2", required=True)
    return parser.parse_args(argv)


def configure_transparent_9_16(scene):
    scene.render.resolution_x = 1080
    scene.render.resolution_y = 1920
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.film_transparent = True
    if scene.view_settings:
        scene.view_settings.view_transform = "Standard"


def download_asset(asset_id, target_path):
    if not asset_id:
        return False
    clean = str(asset_id).replace("rbxassetid://", "").strip()
    if not clean.isdigit():
        return False
    url = f"https://assetdelivery.roblox.com/v1/asset/?id={clean}"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "KodaMesh-Blender/1.0"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = resp.read()
        with open(target_path, "wb") as f:
            f.write(data)
        return os.path.getsize(target_path) > 0
    except Exception:
        return False


def apply_image_to_object(obj, img_path):
    if not obj or not os.path.exists(img_path):
        return
    img = bpy.data.images.load(img_path, check_existing=True)
    img.pack()
    mat = obj.active_material or bpy.data.materials.new(name=f"Mat_{obj.name}")
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    links = mat.node_tree.links
    nodes.clear()

    out = nodes.new("ShaderNodeOutputMaterial")
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    tex = nodes.new("ShaderNodeTexImage")
    tex.image = img

    links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    if "Alpha" in bsdf.inputs:
        links.new(tex.outputs["Alpha"], bsdf.inputs["Alpha"])
    links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    obj.active_material = mat


def attach_item_to_plate(plate_obj, item_key, entry, tmp_dir):
    mesh_id = (entry or {}).get("meshContentId")
    tex_id = (entry or {}).get("textureId")

    mesh_file = os.path.join(tmp_dir, f"{item_key}.mesh")
    tex_file = os.path.join(tmp_dir, f"{item_key}.png")

    has_mesh = download_asset(mesh_id, mesh_file)
    has_tex = download_asset(tex_id, tex_file)

    target = plate_obj
    if has_mesh:
        bpy.ops.mesh.primitive_cube_add(size=0.45, location=plate_obj.location)
        mesh_part = bpy.context.active_object
        mesh_part.name = f"{plate_obj.name}_MeshPart"
        mesh_part.parent = plate_obj
        target = mesh_part

    if has_tex:
        apply_image_to_object(target, tex_file)


def apply_red_blocks(manifest_items, tmp_dir):
    red_entry = manifest_items.get("wool_colored_red.png") or {}
    red_tex_path = os.path.join(tmp_dir, "wool_colored_red.png")
    downloaded = download_asset(red_entry.get("textureId"), red_tex_path)

    for obj in bpy.data.objects:
        if obj.type != "MESH":
            continue
        if obj.name in RED_BLOCK_NAMES or obj.name.startswith("BridgeBlock_Red"):
            if downloaded:
                apply_image_to_object(obj, red_tex_path)
            else:
                mat = obj.active_material or bpy.data.materials.new("ClayRedFallback")
                mat.use_nodes = True
                bsdf = mat.node_tree.nodes.get("Principled BSDF")
                if bsdf:
                    bsdf.inputs["Base Color"].default_value = (0.72, 0.14, 0.14, 1.0)
                obj.active_material = mat


def main():
    args = parse_args()
    with open(args.manifest, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    items = manifest.get("items") or {}
    tmp_dir = os.path.dirname(os.path.abspath(args.manifest))
    scene = bpy.context.scene
    configure_transparent_9_16(scene)

    plates = sorted(
        [o for o in bpy.data.objects if o.type == "MESH" and o.name.startswith(PLATE_PREFIX)],
        key=lambda o: o.name,
    )
    for idx, item_key in enumerate(REQUIRED_ITEMS):
        if idx >= len(plates):
            break
        attach_item_to_plate(plates[idx], item_key, items.get(item_key), tmp_dir)

    apply_red_blocks(items, tmp_dir)

    cam1 = bpy.data.objects.get(CAMERA_1_NAME)
    if cam1:
        scene.camera = cam1
    scene.render.filepath = args.out1
    bpy.ops.render.render(write_still=True)

    cam2 = bpy.data.objects.get(CAMERA_2_NAME)
    if cam2:
        scene.camera = cam2
    scene.render.filepath = args.out2
    bpy.ops.render.render(write_still=True)


if __name__ == "__main__":
    main()
