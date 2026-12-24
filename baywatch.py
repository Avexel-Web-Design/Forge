"""Baywatch flat-sheet ATC planning. All lengths are inches."""
from copy import copy, deepcopy
from math import ceil, isfinite
from pathlib import Path

import yaml
from shapely.geometry import Point, Polygon
from shapely.geometry.polygon import orient
from shapely.ops import unary_union

PROFILE = yaml.safe_load(Path(__file__).with_suffix('.yaml').read_text())
MACHINE = PROFILE['machines'][PROFILE['default_machine']]
CHANGER = MACHINE['tool_changer']
TOOLS = {t['number']: t for t in CHANGER['tools']}
ORDER = [(entry['group'], entry['tool']) for entry in CHANGER['operation_order']]
BY_GROUP = {group: TOOLS[number] for group, number in ORDER}
if (CHANGER['trigger'] != 'M6' or list(BY_GROUP) != ['interior', 'detail', 'holes', 'perimeter']
        or len(ORDER) != 4 or BY_GROUP['interior'] != BY_GROUP['perimeter']
        or [(BY_GROUP[g]['type'], BY_GROUP[g]['diameter']) for g, _ in ORDER] !=
        [('endmill', .25), ('endmill', .125), ('drill', .201), ('endmill', .25)]):
    raise ValueError('Unsupported Baywatch tool table or operation order')


CAD_EPS = .002  # closes seams between adjacent CAD faces and drops tessellation slivers


def _clean(geom):
    return (geom.buffer(CAD_EPS, join_style='mitre').buffer(-2 * CAD_EPS, join_style='mitre')
            .buffer(CAD_EPS, join_style='mitre'))


def cad_model(pp):
    """Floor heights recognized from the Onshape faces of a 2.5D (layered) part.

    The DXF holds one layer per face height. Layers strictly between the spoilboard and the
    stock top are floors; area inside the outline that no face covers goes through. The
    perimeter becomes the true outline, so ledges below the top face are machined too."""
    if not pp.layer_data:
        return None
    if getattr(pp, '_cad', None) is None:
        top = pp.material_top
        layers = list(pp.layer_data.values())
        polys = [p for layer in layers for p in layer['polygons'] if not p.is_empty]
        outline = unary_union([Polygon(p.exterior) for p in polys])
        floors = {}
        for layer in layers:
            if .01 < layer['depth'] < top - .01:
                floors.setdefault(round(layer['depth'], 4), []).extend(layer['polygons'])
        through = _clean(outline.difference(unary_union(polys)))
        face = Polygon(pp.perimeter) if pp.perimeter else outline
        pp._cad = {'through': through, 'top_face': face,
                   'floors': sorted((z, unary_union(g)) for z, g in floors.items())}
        if outline.geom_type == 'Polygon' and outline.area > face.area + 1e-3:
            ring = orient(Polygon(outline.exterior), 1.0 if Polygon(pp.perimeter).exterior.is_ccw else -1.0)
            pp.perimeter = list(ring.exterior.coords)[:-1]
    return pp._cad


def region(key, shape):
    if key.startswith('h'):
        return Point(shape['center']).buffer(shape['diameter'] / 2, 64)
    return Polygon(shape)


def cad_levels(pp, key, shape):
    """Return [(z, area)] shallow to deep for one feature; z None means through.

    Each area is everything in the feature whose floor is at or below z, so the areas nest
    and every step starts on material the previous step already cleared."""
    cad = cad_model(pp)
    area = region(key, shape)
    if key == 'outer':
        area = Polygon(pp.perimeter).difference(cad['top_face'])
    levels, reached = [], cad['through']
    for z, floor in cad['floors']:
        reached = reached.union(floor)
        if floor.intersection(area).area > 1e-4:
            levels.append((z, _clean(reached.intersection(area))))
    levels.reverse()
    through = _clean(cad['through'].intersection(area))
    if through.area > 1e-4:
        levels.append((None, through))
    return [(z, geom) for z, geom in levels if geom.area > 1e-4]


def contour(cut, ring, side):
    """Contour a closed ring with the cutter outside or inside the line. Climb milling either
    way: clockwise when keeping the inside, counterclockwise when keeping the outside."""
    outside = side == 'outside'
    return cut._generate_contour_gcode(ring, 'perimeter' if outside else 'pocket',
                                       1 if outside else -1, outside, False)


def cad_steps(cut, levels, through_op, side='inside'):
    lines, start = [], None
    for z, geom in levels:
        step = copy(cut)
        if z is not None:
            step.cut_depth = z
            step.tabs_enabled = False
        if start is not None:
            step.material_top = start  # already cleared down to here
        for poly in getattr(geom, 'geoms', [geom]):
            if poly.geom_type != 'Polygon' or poly.area <= 1e-4:
                continue
            poly = orient(poly, 1.0)
            if z is None and through_op == 'contour' and not poly.interiors:
                lines += contour(step, list(poly.exterior.coords)[:-1], side)
            elif poly.interiors:
                lines += step._generate_pocket_gcode_from_polygon(poly)
            else:
                lines += step._generate_pocket_gcode(list(poly.exterior.coords)[:-1])
        start = step.cut_depth
    return lines


def _anchors(pp):
    return [p for line in pp.polylines for p in line] + [c['center'] for c in pp.circles]


def map_manual_tabs(raw, placed, operations):
    """Move manual tab points from the toolpath editor's drawing frame onto the placed part.

    The editor draws the part normalized to its lower-left corner; the job then rotates,
    flips and places it. Both come from the same loaded DXF with vertices in the same order,
    so three well-spread vertices define the affine map between the frames exactly."""
    import numpy as np
    view = deepcopy(raw)
    view.transform_coordinates('bottom-left', 0, enforce_bounds=False)
    src, dst = np.array(_anchors(view), float), np.array(_anchors(placed), float)
    minx, miny = view.bounding_box()[:2]
    if len(src) < 3 or src.shape != dst.shape:
        raise ValueError('Could not place manual tabs on this part. Reimport it.')
    a = 0
    b = int(np.argmax(((src - src[a]) ** 2).sum(1)))
    u, v = src[b] - src[a], src - src[a]
    c = int(np.argmax(np.abs(u[0] * v[:, 1] - u[1] * v[:, 0])))
    basis = np.c_[src[[a, b, c]], np.ones(3)]
    if abs(np.linalg.det(basis)) < 1e-9:
        raise ValueError('Could not place manual tabs on this part. Reimport it.')
    matrix = np.linalg.solve(basis, dst[[a, b, c]])
    mapped = {}
    for key, choice in operations.items():
        if isinstance(choice, dict) and isinstance(choice.get('tabs'), list):
            pts = choice['tabs']
            if len(pts) > 50 or not all(isinstance(t, (list, tuple)) and len(t) == 2 and all(
                    type(v) in (float, int) and isfinite(v) for v in t) for t in pts):
                raise ValueError('Invalid manual tab positions.')
            xy = np.array([[t[0] + minx, t[1] + miny, 1] for t in pts], float).reshape(-1, 3)
            choice = dict(choice, tabs=[[float(x), float(y)] for x, y in xy @ matrix])
        mapped[key] = choice
    return mapped


def features(pp):
    """Return features in optimized order, keyed by source entity, not travel order."""
    cad_model(pp)
    for hole in pp.holes:
        yield hole['feature'], hole
    for pocket in pp.pockets:
        yield pp.pocket_ids[id(pocket)], pocket
    if pp.perimeter:
        yield 'outer', pp.perimeter


# Tool identities are independent of the team's configurable ATC slot numbers.
CUTTERS = {'main': BY_GROUP['interior'], 'detail': BY_GROUP['detail'], 'drill': BY_GROUP['holes']}
PHASES = ORDER + [('detail_perimeter', CUTTERS['detail']['number'])]


def hole_tool(key, shape):
    if not key.startswith('h'):
        return 'drill'
    # Break equal-distance ties toward the smaller cutter.
    diameter = round(shape['diameter'], 10)
    def distance(name):
        size = CUTTERS[name]['diameter']
        return round(abs(size - diameter), 10), size
    return min(CUTTERS, key=distance)


def suggested_cut(pp, key, shape):
    if key == 'outer':
        return 'contour', 'main'
    if key.startswith('h'):
        # Ignore only floating-point noise from converting metric DXFs.
        diameter = round(shape['diameter'], 10)
        if diameter <= .25:
            return 'hole', hole_tool(key, shape)
        small = shape['diameter'] < CUTTERS['main']['diameter'] * pp.config.min_millable_hole_multiplier
    else:
        inset = Polygon(shape).buffer(-CUTTERS['main']['diameter'] / 2)
        small = inset.is_empty or inset.geom_type != 'Polygon'
    return 'pocket', 'detail' if small else 'main'


def center(key, shape):
    if key.startswith('h'):
        return shape['center']
    centroid = Polygon(shape).centroid
    return centroid.x, centroid.y


def describe_features(pp, minx, miny):
    for key, shape in features(pp):
        operation, tool = suggested_cut(pp, key, shape)
        x, y = center(key, shape)
        item = {'id': key, 'options': ['hole', 'pocket', 'contour', 'none'],
                'suggested': operation, 'suggestedTool': tool, 'holeTool': hole_tool(key, shape),
                'center': [round(x - minx, 5), round(y - miny, 5)]}
        if pp.layer_data:
            # Depths below the stock top, shallow to deep; null is Through.
            item['cadDepths'] = [None if z is None else round(pp.material_top - z, 4)
                                 for z, _ in cad_levels(pp, key, shape)]
        yield item


PECK_CLEARANCE = .02


def drill_hole(pp, point):
    x, y = point
    lines = [f'G0 Z{pp.retract_height:.4f}', f'G0 X{x:.4f} Y{y:.4f}']
    steps = ceil((pp.material_top - pp.cut_depth) / pp.peck_drill_depth)
    for i in range(1, steps + 1):
        z = max(pp.cut_depth, pp.material_top - i * pp.peck_drill_depth)
        if i > 1:  # back down the open hole, stopping just above the last peck
            lines.append(f'G0 Z{pp.material_top - (i - 1) * pp.peck_drill_depth + PECK_CLEARANCE:.4f}')
        lines.extend([f'G1 Z{z:.4f} F{pp.plunge_rate}', f'G0 Z{pp.retract_height:.4f}'])
    return lines


def phases(pp, plan=None):
    if pp.errors:
        return {'errors': pp.errors}
    items = dict(features(pp))
    if plan is not None and (not isinstance(plan, dict) or plan.keys() != items.keys()):
        raise ValueError('Toolpath features changed. Reimport the part.')
    main, detail = copy(pp), copy(pp)
    main.layer_data = detail.layer_data = None  # CAD depths are applied per feature below
    detail.tool_diameter = detail.corner_slowdown_zone = BY_GROUP['detail']['diameter']
    detail.tool_radius = detail.tool_diameter / 2
    detail.min_millable_hole = detail.tool_diameter * pp.config.min_millable_hole_multiplier
    detail.max_slotting_depth *= detail.tool_diameter / main.tool_diameter
    if hasattr(pp, 'machine_settings'):
        settings = pp.machine_settings
        for tool, cut in (('detail', detail), ('main', main)):
            prefix = f'{pp.material_key}_{tool}_'
            cut.max_slotting_depth = settings[prefix + 'contour_step']
            cut.max_pocket_depth = settings[prefix + 'pocket_step']
    result = {group: [] for group, _ in PHASES}
    result['tab_removal'] = []
    for key, shape in items.items():
        choice = plan[key] if plan is not None else {
            'operation': 'auto', 'depth': 'cad' if pp.layer_data else None}
        if not isinstance(choice, dict) or choice.get('operation') not in (
                'auto', 'hole', 'pocket', 'contour', 'none', 'skip', 'drill'):
            raise ValueError('Unsupported operation for this feature.')
        op = choice['operation']
        if op in ('none', 'skip'):
            continue
        depth = choice.get('depth')
        levels = None
        if depth == 'cad':
            if not pp.layer_data:
                raise ValueError('From CAD needs a part imported from Onshape in 2.5D mode.')
            levels = cad_levels(pp, key, shape)
            if key == 'outer':
                # Clear any ledges below the top face, then cut the outline through.
                levels = [(z, g) for z, g in levels if z is not None] or None
                depth = None
            elif not levels:
                continue  # nothing below the stock top here
            else:
                depth = None if levels[-1][0] is None else pp.material_top - levels[-1][0]
                # One level covering the whole region is an ordinary Through or Depth cut.
                if len(levels) == 1 and region(key, shape).symmetric_difference(levels[0][1]).area < 1e-3:
                    levels = None
        elif depth is not None and (type(depth) not in (float, int) or not .0001 <= depth <= pp.material_top - .0001):
            raise ValueError('Enter a positive depth below stock thickness or choose Through.')
        side = choice.get('side') or ('outside' if key == 'outer' else 'inside')
        if side not in ('inside', 'outside'):
            raise ValueError('Contour side must be Inside or Outside.')
        suggested, default_tool = suggested_cut(pp, key, shape)
        if op == 'drill':  # Legacy clients requested only matching drill diameters.
            if not key.startswith('h') or abs(shape['diameter'] - CUTTERS['drill']['diameter']) > pp.tolerance:
                raise ValueError('Drill diameter does not match.')
            op = 'hole'
        if op == 'auto' and suggested in ('hole', 'contour'):
            op = suggested
        hole = key.startswith('h')
        if op == 'hole':
            tool = choice.get('tool', hole_tool(key, shape))
        else:
            tool = choice.get('tool', 'detail' if default_tool == 'drill' else default_tool)
        if tool not in ('main', 'detail', 'drill') or (tool == 'drill' and op != 'hole'):
            raise ValueError('The drill is only available for Hole. Choose an endmill.')
        exterior = key == 'outer' and op == 'contour'
        group = {'main': 'interior', 'detail': 'detail', 'drill': 'holes'}[tool]
        if exterior:
            group = 'detail_perimeter' if tool == 'detail' else 'perimeter'
        cut = copy(detail if tool == 'detail' else main)
        if hasattr(pp, 'material_key'):
            prefix = f'{pp.material_key}_{tool}_'
            for field in ('feed_rate', 'plunge_rate', 'ramp_feed_rate'):
                if prefix + field in settings:
                    setattr(cut, field, settings[prefix + field])
        if hole and op != 'hole' and not (op == 'contour' and side == 'outside') and shape['diameter'] < cut.min_millable_hole:
            return {'errors': [f'{shape["diameter"]:.4f}" region requires a smaller cutter or Hole.']}
        cut.holes, cut.pockets, cut.perimeter = [], [], None
        cut._pending_clearance_rapid = True
        cut._deferred_tab_positions = []
        if depth is not None:
            cut.cut_depth = pp.material_top - depth
            cut.tabs_enabled = False
        # Tabs: 'auto' spaces them evenly, 'none' cuts free, a list places them by hand.
        tabs = choice.get('tabs') or 'auto'
        if tabs == 'none' or tabs == []:
            tabs_on = False
        elif isinstance(tabs, list):
            if len(tabs) > 50 or not all(
                    isinstance(t, (list, tuple)) and len(t) == 2
                    and all(type(v) in (float, int) and isfinite(v) for v in t) for t in tabs):
                raise ValueError('Invalid manual tab positions.')
            cut.manual_tabs = [tuple(t) for t in tabs]
            tabs_on = True
        elif tabs == 'auto':
            tabs_on = pp.tabs_enabled
        else:
            raise ValueError('Tabs must be Auto, None or a list of positions.')
        if tabs != 'auto':
            cut.tabs_enabled = tabs_on
        if levels and op != 'hole':
            through = op if op != 'auto' else ('contour' if levels[-1][1].area > cut._contour_threshold_area() else 'pocket')
            stepped = copy(cut)
            stepped.cut_depth = pp.cut_depth  # the through step; partial steps set their own
            stepped.tabs_enabled = tabs_on
            if key == 'outer':
                lines = cad_steps(stepped, levels, 'pocket')
                stepped.perimeter = shape
                if exterior and side == 'outside':
                    lines = lines + stepped.generate_part_phases()['perimeter']
                elif exterior:
                    lines = lines + contour(stepped, shape, side)
            else:
                lines = cad_steps(stepped, levels, through, side)
        elif op == 'hole':
            point = center(key, shape)
            if not hole and not Polygon(shape).contains(Point(point)):
                raise ValueError('This region’s center falls outside its boundary. Choose another region.')
            if tool == 'drill' and hasattr(pp, 'machine_settings'):
                # The material peck depth is for plunging endmills. A drill clears its own chips.
                cut.peck_drill_depth = settings['drill_peck']
            lines = drill_hole(cut, point)
        elif exterior and side == 'outside':
            cut.perimeter = shape
            lines = cut.generate_part_phases()['perimeter']
        elif op == 'contour':
            ring = cut._tessellate_circle(*shape['center'], shape['diameter'] / 2) if hole else shape
            lines = contour(cut, ring, side)
        elif op == 'pocket':
            lines = (cut._generate_hole_gcode(*shape['center'], shape['diameter'])
                     if hole else cut._generate_pocket_gcode(shape))
        else:
            if hole:
                cut.holes = [dict(shape, needs_peck_drill=False)]
            else:
                cut.pockets = [shape]
            lines = cut._generate_interior_gcode(False)
        if not lines and not pp.errors:
            raise ValueError('Could not generate this feature with the installed tools.')
        result[group].extend(lines)
    result['errors'] = list(pp.errors)
    if not pp.errors and not any(result[group] for group, _ in PHASES):
        raise ValueError('Choose at least one operation for each part.')
    return result


def emit(pp, lines, jobs, emit_phase):
    used = {n for group, n in PHASES if any(job.get(group) for job in jobs)}
    pp.used_tools = {key: pp.tool_slots.get(t['number'], t['number'])
                     for key, t in CUTTERS.items() if t['number'] in used}
    single = len(used) == 1
    lines.extend(['(BAYWATCH 7790 - DRAFT - SIMULATION ONLY)',
                  '(Operations: MULTI-PART JOB - Z0 SPOILBOARD)',
                  f'({pp.material_name} - {pp.material_top:.4f} IN - ATC TIME EXCLUDED)',
                  'M5', 'G20', 'G90', 'G17', 'G94', 'G54'])
    if hasattr(pp, 'work_origin'):
        ox, oy = pp.work_origin
        lines.append(f'(G54 ORIGIN FROM STOCK LOWER LEFT: X{ox:.4f} Y{oy:.4f} IN)')
    active = None
    phases = PHASES
    if getattr(pp, 'tool_order', None):
        priority = [CUTTERS[name]['number'] for name in pp.tool_order]
        # Complete internal work across the sheet before releasing any parts.
        phases = sorted(PHASES, key=lambda phase: (
            phase[0].endswith('perimeter'), priority.index(phase[1])))
    for group, number in phases:
        if not any(job.get(group) for job in jobs):
            continue
        tool = next(key for key, t in CUTTERS.items() if t['number'] == number)
        number = pp.used_tools[tool]
        if number != active:
            if active is not None:
                lines.extend([f'G0 Z{pp._safe_z():.4f}', 'M5'])
            rpm = pp.machine_settings[f'{pp.material_key}_{tool}_spindle_speed']
            if single:
                lines.append(f"(MANUALLY LOAD T{number} - {CUTTERS[tool]['diameter']} IN {CUTTERS[tool]['type'].upper()})")
            else:
                lines.extend([f'M6 T{number}', 'G20', 'G90', 'G17', 'G94', 'G54'])
            lines.extend([f'G0 Z{pp._safe_z():.4f}', f'S{rpm} M3', 'G4 P2'])
            active = number
        emit_phase(group.upper(), group)


def preflight(pp, code, width, height):
    """Check the final inch/G54 sheet program. No machine position is assumed."""
    import re
    import math
    settings = pp.machine_settings
    tools = pp.used_tools
    blocked = []
    pending = []
    single = len(tools) == 1
    ox, oy = pp.work_origin
    x = y = z = 0.
    xmin = ymin = zmin = zmax = 0.
    xmax, ymax = width, height
    current = next(iter(tools)) if single else None
    peaks = {tool: 0. for tool in tools}
    for raw in code.splitlines():
        line = raw.partition(';')[0].strip()
        if not line or line.startswith('('):
            continue
        cmd = line.split()[0]
        if cmd == 'M6':
            current = next((k for k,n in tools.items() if line == f'M6 T{n}'), None)
            if single or not current:
                blocked.append('Unexpected tool change.')
                break
            continue
        if cmd in ('G20','G90','G17','G94','G54','G4','M5','M30') or re.fullmatch(r'S\d+ M3',line):
            continue
        if not current or cmd not in ('G0','G1','G2','G3'):
            blocked.append('Cannot verify program motion.')
            break
        words = {v[0]:float(v[1:]) for v in line.split()[1:]}
        if not all(math.isfinite(v) for v in words.values()):
            blocked.append('Invalid motion coordinates.')
            break
        nx, ny, nz = words.get('X',x), words.get('Y',y), words.get('Z',z)
        if cmd == 'G0' and (nx,ny) != (x,y) and min(z,nz) <= pp.material_top:
            blocked.append('Rapid XY move at or below the stock surface.')
            break
        peaks[current] = max(peaks[current],nz)
        zmin, zmax = min(zmin,nz), max(zmax,nz)
        # The first Z-only retract has no known machine XY position.
        if 'X' in words or 'Y' in words or cmd in ('G2','G3'):
            points = [(nx,ny)]
            if cmd in ('G2','G3'):
                i,j = words.get('I',0),words.get('J',0)
                cx,cy,r = x+i,y+j,math.hypot(i,j)
                if not r or abs(math.hypot(nx-cx,ny-cy)-r) > .001:
                    blocked.append('Cannot verify arc radius.')
                    break
                # Include cardinal extrema along the sweep, including full helices.
                direction = 1 if cmd == 'G3' else -1
                start = math.atan2(-j,-i)
                sweep = (direction*(math.atan2(ny-cy,nx-cx)-start)) % math.tau
                for a in (0,math.pi/2,math.pi,3*math.pi/2):
                    if (x,y)==(nx,ny) or (direction*(a-start)) % math.tau <= sweep:
                        points.append((cx+r*math.cos(a),cy+r*math.sin(a)))
            radius = CUTTERS[current]['diameter']/2
            for px,py in points:
                xmin, xmax = min(xmin,px+ox-radius),max(xmax,px+ox+radius)
                ymin, ymax = min(ymin,py+oy-radius),max(ymax,py+oy+radius)
        x,y,z = nx,ny,nz
    if zmin < -settings['wasteboard'] - 1e-7:
        blocked.append('Cut exceeds the team wasteboard allowance.')
    if xmax-xmin > settings['travel_x']+1e-7 or ymax-ymin > settings['travel_y']+1e-7:
        blocked.append('Stock and cutter sweep exceed configured XY travel.')
    labels = []
    for key,number in tools.items():
        tool = CUTTERS[key]
        label = f"T{number} · {tool['diameter']}″ {tool['type']}"
        labels.append(label)
        limit = settings[key+'_z']
        if not limit:
            pending.append(f'{label}: enter measured usable Z in Settings.')
        elif peaks[key] > limit + 1e-7:
            blocked.append(f'{label}: retract exceeds {limit}″ usable Z.')
        if not settings[f'{pp.material_key}_{key}_reviewed']:
            pending.append(f'{label}: review {pp.material_name} feeds and speeds in Settings.')
    return dict(blocked=blocked + pending, violations=blocked, tools=labels, manual_tool=next(iter(tools.values())) if single else None,
                z_min=zmin, z_max=zmax,
                margins=[math.ceil(max(0,v-1e-9)*10000)/10000 for v in (-xmin,xmax-width,-ymin,ymax-height)])
